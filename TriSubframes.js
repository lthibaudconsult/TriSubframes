// TriSubframes.js — tri automatique des brutes avec SubframeSelector
// Défauts réglés pour FSQ85ED + flattener 1.01 (455 mm) + IMX571 (3,76 µm), gain 100 HCG.
//
// Parcourt un dossier source (sous-dossiers par date inclus), groupe les brutes par
// filtre + temps de pose + caméra (en-têtes FITS), mesure chaque groupe avec SubframeSelector
// et range les poses dans (par défaut <sortie> = le dossier source lui-même) :
//    <sortie>/tri/<FILTRE>/     brutes retenues
//    <sortie>/rejet/<FILTRE>/   brutes écartées
//    <sortie>/rapport_tri.csv   mesures et raison de chaque rejet
// Les dossiers tri/ et rejet/ sont ignorés si on relance le script sur le même dossier.
// Flats, darks, bias et masters sont ignorés. Les derniers réglages sont mémorisés.
//
// Installation : Script > Feature Scripts... > Add > (dossier de ce fichier) > Done
// Il apparaît ensuite dans Script > Utilities > TriSubframes.

#feature-id    Utilities > TriSubframes
#feature-info  Tri automatique des brutes par filtre avec SubframeSelector : \
               rangement en tri/<filtre> et rejet/<filtre>, rapport CSV.

#include <pjsr/DataType.jsh>
#include <pjsr/StdButton.jsh>
#include <pjsr/StdIcon.jsh>
#include <pjsr/Sizer.jsh>
#include <pjsr/FrameStyle.jsh>
#include <pjsr/NumericControl.jsh>

#define TITLE   "TriSubframes"
#define VERSION "1.4"
#define SKEY    "TriSubframes/v13/"

// ---------------------------------------------------------------- réglages
function Params() {
   this.src = "";
   this.out = "";
   this.outMode = "same";     // "same" : tri/ et rejet/ créés dans le dossier source | "other" : dossier "out"
   this.mode = "copy";        // "copy" | "move"
   this.scale = 1.70;         // "/px  (206.265 x 3.76 / 455)
   this.gain = 0.25;          // e-/ADU — approximatif, sans effet sur le classement
   // Sigma robuste = 1,4826 x écart absolu médian (MAD) : insensible aux valeurs aberrantes.
   // 3 sigma = seuil classique d'une valeur aberrante.
   // Tous les critères sont relatifs au groupe : on part du principe que la majorité des poses est bonne.
   this.minGroup = 8;         // en dessous : pas de statistique fiable, aucune pose n'est écartée
   this.fwhmSigmaMax = 3.0;   // rejet si FWHM > médiane + N sigma (flou, mise au point, turbulence)
   this.eccSigmaMax = 3.0;    // rejet si excentricité > médiane + N sigma (les plus ovales : suivi, vent)
   this.starsSigmaMin = -3.0; // rejet si nb d'étoiles < médiane - N sigma (nuages)
   this.psfswSigmaMin = -3.0; // rejet si PSF Signal Weight < médiane - N sigma (voile, brume)
   this.bgSigmaMax = 4.0;     // fond de ciel > médiane + N sigma ...
   this.cloudConfirmSigma = -1.5; // ... ET étoiles ou signal < médiane - N sigma = nuage éclairé.
                              // Un fond élevé seul (Lune, pollution lumineuse) n'est pas un motif de rejet.
   this.keepDir = "tri";
   this.rejectDir = "rejet";

   var STR = ["src", "out", "outMode", "mode"];
   var NUM = ["scale", "gain", "minGroup", "fwhmSigmaMax", "eccSigmaMax", "starsSigmaMin", "psfswSigmaMin", "bgSigmaMax", "cloudConfirmSigma"];
   this.load = function () {
      for (var i = 0; i < STR.length; ++i) {
         var v = Settings.read(SKEY + STR[i], DataType_String);
         if (Settings.lastReadOK && v != null) this[STR[i]] = v;
      }
      for (var i = 0; i < NUM.length; ++i) {
         var v = Settings.read(SKEY + NUM[i], DataType_Double);
         if (Settings.lastReadOK && v != null) this[NUM[i]] = v;
      }
   };
   this.save = function () {
      for (var i = 0; i < STR.length; ++i) Settings.write(SKEY + STR[i], DataType_String, this[STR[i]]);
      for (var i = 0; i < NUM.length; ++i) Settings.write(SKEY + NUM[i], DataType_Double, this[NUM[i]]);
   };
   this.reset = function () {
      var d = new Params();
      for (var i = 0; i < NUM.length; ++i) this[NUM[i]] = d[NUM[i]];
   };
}

// ---------------------------------------------------------------- outils
var LOG = File.systemTempDirectory + "/trisubframes_log.txt";
function log(s) {
   console.writeln(s);
   try {
      var f = new File;
      if (File.exists(LOG)) { f.openForReadWrite(LOG); f.seekEnd(); } else f.createForWriting(LOG);
      f.outTextLn(s); f.close();
   } catch (e) {}
}
function norm(p) { return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(); }
function safeName(s) { return (s || "SansFiltre").replace(/[\\\/:*?"<>|]/g, "_").trim() || "SansFiltre"; }
function median(a) {
   var s = a.slice().sort(function (x, y) { return x - y; });
   var n = s.length;
   return n == 0 ? 0 : (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2);
}
function meanDev(a, m) {
   var t = 0; for (var i = 0; i < a.length; ++i) t += Math.abs(a[i] - m);
   return (a.length ? t / a.length : 0) || 1e-12;
}
// sigma robuste : 1,4826 x MAD (= écart-type pour une distribution normale),
// quasi insensible aux valeurs aberrantes (passages nuageux, etc.)
function robustSigma(a, m) {
   var d = a.map(function (x) { return Math.abs(x - m); });
   var s = 1.4826 * median(d);
   return s > 0 ? s : 1.2533 * meanDev(a, m);
}

function listFiles(dir, skip, out) {
   var ff = new FileFind;
   if (ff.begin(dir + "/*")) do {
      if (ff.name == "." || ff.name == "..") continue;
      var p = dir + "/" + ff.name;
      if (ff.isDirectory) {
         if (skip.indexOf(norm(p)) < 0) listFiles(p, skip, out);
      } else {
         var e = File.extractExtension(ff.name).toLowerCase();
         if (e == ".xisf" || e == ".fits" || e == ".fit" || e == ".fts") out.push(p);
      }
   } while (ff.next());
   return out;
}

function readKeys(path) {
   var k = {};
   try {
      var F = new FileFormat(File.extractExtension(path).toLowerCase(), true, false);
      var ff = new FileFormatInstance(F);
      var info = ff.open(path, "verbosity 0");
      if (info && info.length) {
         var kws = ff.keywords;
         for (var i = 0; i < kws.length; ++i) {
            var n = kws[i].name.trim();
            if (!(n in k)) k[n] = kws[i].strippedValue.trim();
         }
      }
      ff.close();
   } catch (e) { k.__err = e.message; }
   return k;
}

function measure(files, P0) {
   var P = new SubframeSelector;
   P.routine = SubframeSelector.prototype.MeasureSubframes;
   var rows = [];
   for (var i = 0; i < files.length; ++i) rows.push([true, files[i], "", ""]);
   P.subframes = rows;
   P.subframeScale = P0.scale;
   P.cameraGain = P0.gain;
   P.cameraResolution = SubframeSelector.prototype.Bits16;
   P.scaleUnit = SubframeSelector.prototype.ArcSeconds;
   P.dataUnit = SubframeSelector.prototype.Electron;
   P.psfFit = SubframeSelector.prototype.Moffat4;
   P.hotPixelFilterRadius = 1;
   P.fileCache = false;
   P.executeGlobal();
   // colonnes de P.measurements : 3 path, 5 FWHM, 6 Eccentricity, 7 PSFSignalWeight, 10 Median, 14 Stars
   var res = {};
   var M = P.measurements;
   for (var i = 0; i < M.length; ++i)
      res[M[i][3]] = { fwhm: M[i][5], ecc: M[i][6], psfsw: M[i][7], bg: M[i][10], stars: M[i][14] };
   return res;
}

function place(src, dir, mode) {
   if (!File.directoryExists(dir)) File.createDirectory(dir, true);
   var name = File.extractName(src), ext = File.extractExtension(src);
   var dst = dir + "/" + name + ext;
   for (var n = 1; File.exists(dst); ++n) dst = dir + "/" + name + "_" + n + ext;
   if (mode == "move") File.move(src, dst); else File.copyFile(dst, src);
}

// ---------------------------------------------------------------- traitement
function run(S) {
   if (S.outMode != "other" || !S.out) S.out = S.src;
   if (File.exists(LOG)) File.remove(LOG);
   console.show();
   console.abortEnabled = true;
   log("<b>" + TITLE + " " + VERSION + "</b> | source=" + S.src + " | sortie=" + S.out + " | mode=" + S.mode);
   var keepRoot = S.out + "/" + S.keepDir, rejRoot = S.out + "/" + S.rejectDir;

   var files = listFiles(S.src, [norm(keepRoot), norm(rejRoot)], []);
   var groups = {}, filterExp = {}, skipped = 0;
   for (var i = 0; i < files.length; ++i) {
      if (console.abortRequested) throw new Error("Interrompu");
      var k = readKeys(files[i]);
      var typ = (k.IMAGETYP || "light").toLowerCase();
      if (typ.indexOf("light") < 0 || typ.indexOf("master") >= 0) { ++skipped; continue; }
      var filt = safeName(k.FILTER);
      var exp = parseFloat(k.EXPTIME || k.EXPOSURE || "0").toFixed(0);
      var cam = k.INSTRUME || "?";
      var g = filt + "|" + exp + "|" + cam + "|" + (k.XBINNING || "1");
      (groups[g] = groups[g] || { filt: filt, exp: exp, cam: cam, files: [] }).files.push(files[i]);
      (filterExp[filt] = filterExp[filt] || {})[exp + "|" + cam] = true;
   }
   log(files.length + " fichiers trouves, " + skipped + " ignores (flats/darks/bias/masters)");
   var nLights = 0; for (var g in groups) nLights += groups[g].files.length;
   if (nLights == 0) {
      log("DONE poses=0 : aucune brute a trier (rien n'a ete modifie)");
      return { tot: 0, rej: 0, errs: 0, report: "" };
   }

   if (!File.directoryExists(S.out)) File.createDirectory(S.out, true);
   var now = new Date;
   function pad(n) { return (n < 10 ? "0" : "") + n; }
   var reportPath = S.out + "/rapport_tri_" + now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) +
      "_" + pad(now.getHours()) + pad(now.getMinutes()) + ".csv";
   var movedFrom = {};
   var rep = new File; rep.createForWriting(reportPath);
   rep.outTextLn("filtre;pose_s;camera;fichier;fwhm;ecc;etoiles;psfsw;fond;fwhmSigma;eccSigma;etoilesSigma;psfswSigma;fondSigma;verdict;raison");
   var tot = 0, rej = 0, errs = 0;

   for (var key in groups) {
      var G = groups[key];
      var variants = 0; for (var v in filterExp[G.filt]) ++variants;
      var sub = G.filt + (variants > 1 ? "_" + G.exp + "s_" + safeName(G.cam) : "");
      log("Groupe " + G.filt + " " + G.exp + "s " + G.cam + " : " + G.files.length + " poses -> " + sub);
      var m = measure(G.files, S);
      var vals = [];
      for (var i = 0; i < G.files.length; ++i) if (m[G.files[i]]) vals.push(m[G.files[i]]);
      var F = vals.map(function (x) { return x.fwhm; }), E = vals.map(function (x) { return x.ecc; }),
          T = vals.map(function (x) { return x.stars; }), W = vals.map(function (x) { return x.psfsw; }),
          B = vals.map(function (x) { return x.bg; });
      var mF = median(F), mE = median(E), mT = median(T), mW = median(W), mB = median(B);
      var dF = robustSigma(F, mF), dE = robustSigma(E, mE), dT = robustSigma(T, mT),
          dW = robustSigma(W, mW), dB = robustSigma(B, mB);
      var stat = vals.length >= S.minGroup, grej = 0;

      for (var i = 0; i < G.files.length; ++i) {
         var p = G.files[i], x = m[p], why = [], sF = 0, sE = 0, sT = 0, sW = 0, sB = 0;
         if (!x) why.push("mesure impossible");
         else {
            sF = (x.fwhm - mF) / dF; sE = (x.ecc - mE) / dE; sT = (x.stars - mT) / dT;
            sW = (x.psfsw - mW) / dW; sB = (x.bg - mB) / dB;
            if (stat) {
               if (sF >= S.fwhmSigmaMax) why.push("FWHM");
               if (sE >= S.eccSigmaMax) why.push("excentricite");
               if (sT <= S.starsSigmaMin) why.push("peu d'etoiles");
               if (sW <= S.psfswSigmaMin) why.push("signal faible");
               if (sB >= S.bgSigmaMax && (sT <= S.cloudConfirmSigma || sW <= S.cloudConfirmSigma))
                  why.push("nuage (fond eleve + perte d'etoiles/signal)");
            }
         }
         var bad = why.length > 0;
         ++tot; if (bad) { ++rej; ++grej; }
         rep.outTextLn([G.filt, G.exp, G.cam, p,
            x ? x.fwhm.toFixed(3) : "", x ? x.ecc.toFixed(3) : "", x ? x.stars : "", x ? x.psfsw.toExponential(3) : "",
            x ? x.bg.toExponential(4) : "",
            sF.toFixed(2), sE.toFixed(2), sT.toFixed(2), sW.toFixed(2), sB.toFixed(2),
            bad ? "REJET" : "ok", why.join(" + ")].join(";"));
         try {
            place(p, (bad ? rejRoot : keepRoot) + "/" + sub, S.mode);
            if (S.mode == "move") movedFrom[File.extractDrive(p) + File.extractDirectory(p)] = true;
         }
         catch (e) { ++errs; log("  ERREUR " + p + " : " + e.message); }
      }
      log(format("  mediane FWHM %.2f\"  excentricite %.3f  etoiles %d  -> %d retenues, %d rejetees%s",
         mF, mE, mT, G.files.length - grej, grej, stat ? "" : " (groupe < " + S.minGroup + " poses : rien d'ecarte)"));
   }
   rep.close();

   // mode déplacer : supprime les dossiers d'origine devenus vides (et leurs parents vides, jusqu'à la source)
   var removed = 0, srcN = norm(S.src);
   function isEmpty(d) {
      var ff = new FileFind;
      if (ff.begin(d + "/*")) do { if (ff.name != "." && ff.name != "..") return false; } while (ff.next());
      return true;
   }
   for (var d in movedFrom) {
      var cur = d;
      while (norm(cur) != srcN && norm(cur).indexOf(srcN + "/") == 0 && File.directoryExists(cur) && isEmpty(cur)) {
         try { File.removeDirectory(cur); ++removed; } catch (e) { break; }
         cur = cur.replace(/[\/\\][^\/\\]+$/, "");
      }
   }
   if (removed) log(removed + " dossier(s) d'origine vide(s) supprime(s)");

   log("DONE poses=" + tot + " retenues=" + (tot - rej) + " rejetees=" + rej + " erreurs=" + errs + " | rapport : " + reportPath);
   return { tot: tot, rej: rej, errs: errs, report: reportPath };
}

// ---------------------------------------------------------------- interface
function TriDialog(S) {
   this.__base__ = Dialog;
   this.__base__();
   var self = this;
   this.windowTitle = TITLE + " " + VERSION;
   var labelW = this.font.width("Excentricité max (absolue) :") + 8;

   this.info = new Label(this);
   this.info.useRichText = true;
   this.info.wordWrapping = true;
   this.info.frameStyle = FrameStyle_Box;
   this.info.margin = 6;
   this.info.text = "<b>Tri automatique des brutes</b><br/>Les sous-dossiers (dates...) sont parcourus. " +
      "Les poses sont groupées par filtre, temps de pose et caméra, puis rangées dans " +
      "<i>tri/&lt;filtre&gt;</i> et <i>rejet/&lt;filtre&gt;</i>, avec un rapport CSV.";

   function dirRow(label, prop, caption) {
      var lbl = new Label(self);
      lbl.text = label; lbl.minWidth = labelW; lbl.textAlignment = 2 | 0x80; // droite | centre vertical
      var ed = new Edit(self);
      ed.text = S[prop]; ed.minWidth = 420;
      ed.onTextUpdated = function (t) { S[prop] = t; };
      var bt = new ToolButton(self);
      bt.icon = self.scaledResource(":/browser/select-file.png");
      bt.setScaledFixedSize(22, 22);
      bt.toolTip = caption;
      bt.onClick = function () {
         var d = new GetDirectoryDialog;
         d.caption = caption;
         if (S[prop].length) d.initialPath = S[prop];
         if (d.execute()) { S[prop] = d.directory; ed.text = d.directory; }
      };
      var s = new HorizontalSizer; s.spacing = 4;
      s.add(lbl); s.add(ed, 100); s.add(bt);
      return { sizer: s, edit: ed, button: bt };
   }

   var srcRow = dirRow("Source :", "src", "Dossier SOURCE des brutes");
   var outRow = dirRow("Sortie :", "out", "Dossier de SORTIE (tri/ et rejet/)");
   this.sameCB = new CheckBox(this);
   this.sameCB.text = "Créer tri/ et rejet/ dans le dossier source";
   this.sameCB.checked = S.outMode != "other";
   function syncOut() {
      var same = self.sameCB.checked;
      S.outMode = same ? "same" : "other";
      outRow.edit.enabled = !same; outRow.button.enabled = !same;
   }
   this.sameCB.onCheck = function () { syncOut(); };
   syncOut();
   var cbRow = new HorizontalSizer;
   cbRow.addSpacing(labelW + 4); cbRow.add(this.sameCB); cbRow.addStretch();

   this.dirs = new GroupBox(this);
   this.dirs.title = "Dossiers";
   this.dirs.sizer = new VerticalSizer; this.dirs.sizer.margin = 6; this.dirs.sizer.spacing = 4;
   this.dirs.sizer.add(srcRow.sizer);
   this.dirs.sizer.add(cbRow);
   this.dirs.sizer.add(outRow.sizer);

   this.copyRB = new RadioButton(this);
   this.copyRB.text = "Copier (les originaux restent en place)";
   this.copyRB.checked = S.mode != "move";
   this.copyRB.onCheck = function (c) { if (c) S.mode = "copy"; };
   this.moveRB = new RadioButton(this);
   this.moveRB.text = "Déplacer";
   this.moveRB.checked = S.mode == "move";
   this.moveRB.onCheck = function (c) { if (c) S.mode = "move"; };
   this.modeBox = new GroupBox(this);
   this.modeBox.title = "Mode";
   this.modeBox.sizer = new HorizontalSizer; this.modeBox.sizer.margin = 6; this.modeBox.sizer.spacing = 12;
   this.modeBox.sizer.add(this.copyRB); this.modeBox.sizer.add(this.moveRB); this.modeBox.sizer.addStretch();

   var nums = [];
   function num(label, prop, lo, hi, prec, tip) {
      var n = new NumericControl(self);
      n.label.text = label; n.label.minWidth = labelW;
      n.setRange(lo, hi); n.setPrecision(prec);
      n.slider.setRange(0, 1000); n.slider.minWidth = 160;
      n.setValue(S[prop]);
      n.toolTip = tip;
      n.onValueUpdated = function (v) { S[prop] = v; };
      nums.push({ c: n, p: prop });
      return n;
   }
   this.crit = new GroupBox(this);
   this.crit.title = "Instrument et critères";
   this.crit.sizer = new VerticalSizer; this.crit.sizer.margin = 6; this.crit.sizer.spacing = 4;
   this.crit.sizer.add(num("Échelle (\"/px) :", "scale", 0.1, 20, 3, "206.265 x pixel (µm) / focale (mm)"));
   this.crit.sizer.add(num("Gain (e-/ADU) :", "gain", 0.01, 10, 3, "N'influence pas le classement"));
   this.crit.sizer.add(num("FWHM max (sigma) :", "fwhmSigmaMax", 0.5, 5, 2, "Rejet si FWHM > médiane + N sigma"));
   this.crit.sizer.add(num("Excentricité max (sigma) :", "eccSigmaMax", 0.5, 5, 2, "Rejet des poses les plus ovales : excentricité > médiane + N sigma"));
   this.crit.sizer.add(num("Étoiles min (sigma) :", "starsSigmaMin", -5, -0.5, 2, "Rejet si nb d'étoiles < médiane - N sigma (nuages)"));
   this.crit.sizer.add(num("Signal min (sigma) :", "psfswSigmaMin", -5, -0.5, 2, "Rejet si PSF Signal Weight < médiane - N sigma (voile)"));
   this.crit.sizer.add(num("Fond de ciel max (sigma) :", "bgSigmaMax", 1, 10, 2, "Nuage éclairé : fond de ciel > médiane + N sigma, seulement si les étoiles ou le signal baissent aussi (la Lune seule n'écarte rien). 10 = désactivé"));
   this.crit.sizer.add(num("... et perte étoiles/signal :", "cloudConfirmSigma", -5, 0, 2, "Baisse d'étoiles ou de signal (en sigma) qui doit accompagner un fond élevé pour conclure à un nuage"));
   this.crit.sizer.add(num("Taille min d'un groupe :", "minGroup", 3, 50, 0, "En dessous : pas de statistique fiable, aucune pose n'est écartée"));

   this.resetBt = new PushButton(this);
   this.resetBt.text = "Critères par défaut";
   this.resetBt.onClick = function () { S.reset(); for (var i = 0; i < nums.length; ++i) nums[i].c.setValue(S[nums[i].p]); };
   this.okBt = new PushButton(this);
   this.okBt.text = "Lancer le tri";
   this.okBt.defaultButton = true;
   this.okBt.onClick = function () {
      if (!S.src.length || !File.directoryExists(S.src)) {
         new MessageBox("Dossier source introuvable.", TITLE, StdIcon_Error).execute(); return;
      }
      if (S.outMode == "other" && !S.out.length) { new MessageBox("Choisis un dossier de sortie.", TITLE, StdIcon_Error).execute(); return; }
      if (S.mode == "move" && new MessageBox("Les brutes seront DÉPLACÉES de leurs dossiers d'origine vers " +
            (S.outMode == "other" ? S.out : S.src) + "/tri et /rejet. Continuer ?",
            TITLE, StdIcon_Warning, StdButton_Yes, StdButton_No).execute() != StdButton_Yes) return;
      self.ok();
   };
   this.cancelBt = new PushButton(this);
   this.cancelBt.text = "Fermer";
   this.cancelBt.onClick = function () { self.cancel(); };
   this.buttons = new HorizontalSizer; this.buttons.spacing = 6;
   this.buttons.add(this.resetBt); this.buttons.addStretch(); this.buttons.add(this.okBt); this.buttons.add(this.cancelBt);

   this.sizer = new VerticalSizer;
   this.sizer.margin = 8; this.sizer.spacing = 8;
   this.sizer.add(this.info);
   this.sizer.add(this.dirs);
   this.sizer.add(this.modeBox);
   this.sizer.add(this.crit);
   this.sizer.add(this.buttons);
   this.adjustToContents();
}
TriDialog.prototype = new Dialog;

// ---------------------------------------------------------------- main
function main() {
   var S = new Params();
   S.load();
   // automatisation / test : %TEMP%/trisubframes_config.json
   var CONF = File.systemTempDirectory + "/trisubframes_config.json";
   if (File.exists(CONF)) {
      var c = JSON.parse(File.readTextFile(CONF));
      File.remove(CONF);
      if (c.testDialog) { var d = new TriDialog(S); log("DIALOG_OK"); return; }
      for (var k in c) S[k] = c[k];
      run(S);
      return;
   }
   var dlg = new TriDialog(S);
   if (!dlg.execute()) { S.save(); return; }
   S.save();
   try {
      var r = run(S);
      new MessageBox(r.tot == 0 ? "Aucune brute à trier dans ce dossier : rien n'a été modifié." :
         r.tot + " poses triées : " + (r.tot - r.rej) + " retenues, " + r.rej + " rejetées" +
         (r.errs ? ", " + r.errs + " erreur(s)" : "") + ".\n\nRapport : " + r.report,
         TITLE, r.errs ? StdIcon_Warning : StdIcon_Information).execute();
   } catch (e) {
      new MessageBox("Erreur : " + e.message, TITLE, StdIcon_Error).execute();
   }
}

main();
