# th1nk

Application locale où plusieurs petits modèles de langage débattent d'un problème (de code), puis un
arbitre synthétise la réponse. Tout tourne sur la machine, avec Ollama.

La question de départ : sur un même ordinateur, plusieurs petits agents arbitrés arrivent-ils à de
meilleures conclusions qu'un seul modèle ? Si oui, on obtiendrait de meilleurs résultats sans avoir
à augmenter sa mémoire vidéo.

## Fonctionnement

1. L'utilisateur écrit un message et configure des « layers » : agents de débat, arbitres, sources
   documentaires.
2. Le serveur cherche du contexte dans les dossiers indiqués et dans les conversations passées
   (recherche lexicale TF-IDF, sans modèle d'embedding).
3. Un planificateur choisit combien d'extraits injecter selon la fenêtre de contexte du modèle.
4. Les agents répondent à tour de rôle, en flux continu ; l'arbitre rend une réponse et un point
   d'étape réutilisé au tour suivant.
5. La conversation est enregistrée en Markdown.

Réglages par défaut (`src/config.js`) : trois agents `qwen3:4b`, un arbitre `deepseek-r1:8b`, trois
tours d'agents par arbitrage, deux arbitrages.

## Lancer

```sh
npm install
npm start        # interface sur http://127.0.0.1:3000
npm test         # 21 tests unitaires et vérification de syntaxe
```

Ollama doit tourner sur `localhost:11434` avec les modèles configurés.

## Ce qui est mesuré

`npm run benchmark:retrieval` pose 15 questions sur le code de ce dépôt et vérifie que la recherche
retrouve les bons fichiers. Dernier résultat :

| Mesure | Valeur |
| --- | --- |
| Rappel moyen (fichiers attendus retrouvés) | 0,86 |
| Précision moyenne | 0,61 |
| F1 moyen | 0,66 |
| Questions sans aucun bon fichier | 0 sur 15 |
| Contexte injecté en moyenne | 689 tokens estimés |
| Stratégie attendue choisie | 3 fois sur 5 |

## Ce qui ne l'est pas

La qualité du débat lui-même n'a jamais été évaluée : rien ne montre encore que plusieurs agents et
un arbitre répondent mieux qu'un seul appel au même modèle. Le banc d'essai ne couvre que la
recherche documentaire, et seulement sur ce dépôt.

`AUDIT_PROJET.md` décrit le code fichier par fichier et liste les faiblesses connues.
