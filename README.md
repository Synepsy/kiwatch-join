<p align="center"><img src="assets/logo-256.png" width="128" height="128" alt="KiWatch"></p>

# KiWatch — rejoindre une séance

**KiWatch** permet de regarder un film ensemble, chacun chez soi, parfaitement synchronisés.

Ce dépôt ne contient **que la page web** qui s'ouvre quand on clique sur un lien d'invitation KiWatch. Le film, la discussion et la séance ne passent **jamais** par ici.

## Vous avez reçu un lien ?

1. Ouvrez-le : la page s'affiche dans votre navigateur (téléphone, tablette ou ordinateur).
2. Tapez votre pseudo, puis **Rejoindre**.
3. Le film démarre avec les autres.

Rien à installer, aucun compte à créer.

## Vie privée

- Le code de la séance est placé **après le `#`** du lien : les navigateurs ne l'envoient jamais au site. Ce site ne sait donc ni qui regarde, ni quoi, ni avec qui.
- La page ne charge rien d'extérieur : ni publicité, ni pisteur, ni cookie, ni police en ligne.
- Le film arrive **directement** de l'ordinateur de l'hôte, chiffré de bout en bout.

## Contenu

| Chemin | Rôle |
|---|---|
| `index.html` | Accueil ; un lien sans version est envoyé vers la dernière version compatible |
| `versions.json` | Dernière version publiée pour chaque version du protocole web (`"web": { "1": "v0.12" }`) |
| `v<version>/` | L'appli web de chaque version de KiWatch (ajoutée automatiquement) |
| `404.html` | Lien introuvable ; une ancienne version disparue renvoie vers l'accueil |
| `robots.txt` | Pas d'indexation par les moteurs de recherche |
| `assets/` | Logo officiel de KiWatch et icônes de l'onglet |
| `.nojekyll` | Fichiers servis tels quels par GitHub Pages |

## Publication

Les dossiers de version sont **déposés automatiquement** à chaque nouvelle version de KiWatch. Ne rien modifier à la main.

Réglage GitHub Pages : *Settings → Pages → Deploy from a branch → `main` / `(root)`*.

---

© Synepsy. Tous droits réservés. Voir [NOTICE](NOTICE).
