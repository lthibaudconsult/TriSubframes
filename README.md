# TriSubframes

Script [PixInsight](https://pixinsight.com/) qui trie automatiquement les brutes d'astrophotographie : il mesure chaque pose avec **SubframeSelector**, écarte les mauvaises et range le tout par filtre, avec un rapport CSV qui explique chaque rejet.

Plus besoin de passer une soirée à regarder les graphes de SubframeSelector cible par cible : on choisit un dossier, on lance, et on retrouve `tri/` et `rejet/` prêts pour l'empilement.

## Ce qu'il fait

1. Parcourt le dossier source et tous ses sous-dossiers (une nuit par dossier, par exemple).
2. Lit les en-têtes FITS et **groupe les poses par filtre, temps de pose et caméra**. Chaque groupe est jugé séparément. Flats, darks, bias et masters sont ignorés.
3. Mesure chaque groupe avec SubframeSelector : FWHM, excentricité, nombre d'étoiles, PSF Signal Weight, fond de ciel.
4. Écarte uniquement les **valeurs aberrantes** par rapport au groupe, puis copie ou déplace les poses :

```
<sortie>/
   tri/L/            brutes retenues
   tri/Ha/ ...
   rejet/L/          brutes écartées
   rejet/Ha/ ...
   rapport_tri.csv   mesures et raison de chaque rejet
```

Si un filtre a plusieurs temps de pose ou plusieurs caméras, le sous-dossier devient par exemple `L_300s_ATR2600M`. Relancé sur le même dossier, le script ignore `tri/` et `rejet/`.

## Les critères

Tout est **relatif au groupe** : on part du principe que la majorité des poses est bonne, et on ne rejette que celles qui s'en écartent nettement. L'écart se mesure en sigma robuste (1,4826 × écart absolu médian), insensible aux valeurs aberrantes elles-mêmes.

| Rejet si… | Seuil par défaut | Ce que ça attrape |
|---|---|---|
| FWHM > médiane + N σ | 3 σ | Flou, mise au point, turbulence |
| Excentricité > médiane + N σ | 3 σ | Étoiles ovales : suivi, vent, guidage |
| Nombre d'étoiles < médiane − N σ | 3 σ | Nuages |
| PSF Signal Weight < médiane − N σ | 3 σ | Voile, brume |
| Fond de ciel > médiane + 4 σ **et** étoiles ou signal en baisse | 4 σ / 1,5 σ | Nuage éclairé |

- Un fond de ciel élevé seul (Lune, pollution lumineuse) **n'est pas** un motif de rejet.
- Il n'y a pas de seuil absolu d'excentricité : un train optique un peu ovale partout ne fait pas tout rejeter.
- En dessous de 8 poses dans un groupe, la statistique n'est pas fiable : rien n'est écarté.

Tous les seuils se règlent dans la fenêtre du script, qui retient les derniers réglages.

## Installation

1. Téléchargez [`TriSubframes.js`](TriSubframes.js) dans un dossier de votre choix.
2. Dans PixInsight : **Script → Feature Scripts… → Add**, choisissez ce dossier, puis **Done**.
3. Le script apparaît dans **Script → Utilities → TriSubframes**.

Pour un essai ponctuel, **Script → Run Script File…** fonctionne aussi.

## Utilisation

1. Choisissez le **dossier source** (les sous-dossiers sont inclus).
2. Choisissez où créer `tri/` et `rejet/` : dans le dossier source, ou dans un autre dossier.
3. Choisissez **Copier** (les originaux restent en place, conseillé pour un premier essai) ou **Déplacer**.
4. Ajustez si besoin l'échantillonnage ("/pixel) et les seuils, puis lancez.

L'échantillonnage par défaut (1,70"/px) correspond à une FSQ85ED avec flattener 1.01 (455 mm) et un capteur IMX571 (pixels de 3,76 µm). Changez-le pour votre setup : il sert à exprimer la FWHM en secondes d'arc dans le rapport.

## Licence

MIT, voir [LICENSE](LICENSE).
