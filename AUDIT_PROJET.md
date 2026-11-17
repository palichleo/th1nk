# Audit du projet th1nk

> Audit realise le 17 juin 2026. Depuis, le dossier `sandbox` a ete supprime et les conversations de `data/conversations` ne sont plus versionnees : les sections qui les citent decrivent l'etat de cette date.

Ce document decrit le fonctionnement reel observe dans le code du projet. Il se base sur l'arbre actif `src`, qui est celui lance par `package.json`. Le dossier `sandbox` existe aussi, mais il n'est pas utilise par les scripts npm actuels.

## Resume fonctionnel

`th1nk` est une application locale Node.js qui expose une interface web sur `127.0.0.1`. L'utilisateur compose une conversation, configure des layers, puis lance un run multi-agent. Le serveur prepare le tour courant, ajoute eventuellement du contexte documentaire par retrieval local, interroge Ollama en streaming, fait produire des reponses par des agents de debat, puis demande a un arbitre de produire une reponse visible et un checkpoint interne.

Le stockage principal est en Markdown dans `data/conversations`. Les presets et les index de retrieval sont stockes dans `.th1nk`.

## Fonctionnement reel du programme

1. `npm start` execute `node src/main.js`.
2. `src/main.js` charge `CONFIG`, cree le serveur HTTP avec `createWebServer`, puis ecoute sur le port `PORT` ou `3000`.
3. Le serveur sert `src/public/index.html`, `app.css` et `app.js`.
4. Au chargement, le frontend recupere `/api/config`, lit l'historique `/api/conversations`, restaure les layers depuis `localStorage`, puis affiche l'interface.
5. Lorsqu'un message est envoye :
   - nouvelle conversation : le frontend appelle `POST /api/conversations`, puis `POST /api/runs`;
   - conversation existante : le frontend appelle directement `POST /api/runs` avec `conversationId`.
6. `src/webServer.js` normalise les layers recus, construit le runtime agents/retrieval, charge la conversation Markdown, persiste le message utilisateur si necessaire, puis construit un objet `turn`.
7. Le serveur cree un run dans `src/server/runs/runManager.js` et renvoie immediatement un `202` avec le `runId`.
8. Le frontend ouvre un flux SSE sur `/api/runs/:runId/events`.
9. Le run construit le contexte documentaire :
   - historique des conversations via `src/server/retrieval/conversationIndexer.js`;
   - layers retrieval configures par l'utilisateur via `src/retrievalLayer.js`;
   - index lexical local avec cache memoire et fichiers `.th1nk/vector-index/*.json`.
10. Le serveur verifie que les modeles Ollama demandes existent.
11. `src/debateOrchestrator.js` execute les cycles :
    - chaque agent de debat recoit un prompt construit par `src/prompts.js`;
    - les tokens agents sont streamés vers l'UI et persistés comme messages;
    - l'arbitre recoit les reponses recentes, le checkpoint precedent, le message courant et le contexte retrieval;
    - la sortie arbitre attendue est un JSON interne avec `answerToUser` et `checkpoint`.
12. `src/server/storage/turnContext.js` parse la sortie arbitre :
    - extrait `answerToUser` comme Markdown visible;
    - rejette les sorties qui ressemblent a un checkpoint ou un JSON arbitre interne;
    - fabrique un fallback visible si l'arbitre ne donne pas de reponse exploitable;
    - normalise le checkpoint.
13. `src/webUi.js` persiste la reponse finale comme message `kind: "answer"` et le checkpoint comme bloc `th1nk-checkpoint`.
14. Le frontend affiche les tours agents/retrieval dans des blocs de raisonnement et la derniere reponse `kind: "answer"` dans `.final-answer.markdown-body`.
15. En fin de run, la conversation est marquee `complete`, `error` ou `cancelled`.

## Fichiers racine

| Fichier | Utilite |
| --- | --- |
| `.gitignore` | Ignore `node_modules`, `.th1nk` et `outputs`. Il n'ignore pas `data/conversations`, donc les conversations peuvent apparaitre dans Git. |
| `package.json` | Declare l'application CommonJS, les scripts `start`, `dev`, `check`, `test`, et la dependance `blessed`. |
| `package-lock.json` | Verrouille l'installation npm. |

## Code actif dans `src`

| Fichier | Utilite |
| --- | --- |
| `src/main.js` | Point d'entree de production. Cree le serveur web local. |
| `src/dev.js` | Point d'entree dev. Lance le serveur et envoie un evenement reload quand `src/public` change. |
| `src/config.js` | Configuration centrale : chemins, modeles Ollama, limites UI/session, options de contexte et retrieval. |
| `src/webServer.js` | Orchestrateur HTTP principal : routes API, fichiers statiques, preparation des runs, retrieval combine, verification Ollama, execution et evenements SSE. |
| `src/webUi.js` | Adaptateur UI cote serveur. Transforme les etapes du run en evenements SSE et persiste messages/checkpoints. |
| `src/debateOrchestrator.js` | Boucle multi-agent : tours agents, arbitrages, construction des prompts, parsing des decisions arbitre. |
| `src/debateState.js` | Etat en memoire d'un run : reponses agents, arbitrages, tache courante, checkpoint precedent, statistiques. |
| `src/agents.js` | Creation et normalisation des profils agents/arbitres a partir des layers. |
| `src/layers.js` | Normalisation des layers UI, generation des layers par defaut et conversion layers -> runtime agents/retrieval. |
| `src/prompts.js` | Prompts systeme et prompts de tour pour agents et arbitres. Definit le contrat JSON attendu de l'arbitre. |
| `src/ollamaClient.js` | Client Ollama streaming : verification des modeles, appel `/api/chat`, lecture ligne par ligne, retry sans `think` si non supporte. |
| `src/retrievalLayer.js` | Retrieval lexical local : scan de dossiers, chunking, vectorisation TF-IDF/cosinus, cache memoire et cache disque. |
| `src/presetStore.js` | Persistance JSON des presets layers/bots dans `.th1nk/presets`. |
| `src/logger.js` | Logs debug conditionnes par `TH1NK_DEBUG`, logs erreurs toujours actifs. |
| `src/normalize.js` | Petites fonctions partagees de normalisation texte/contenu/entiers. |
| `src/sessionInput.js` | Ancien helper terminal pour demander une configuration de session. Non appele par `main.js` ni `dev.js`. |
| `src/terminalUi.js` | UI terminal Blessed pour une ancienne execution console. Non branchee dans l'entree active. |
| `src/public/index.html` | Structure de l'interface : sidebar, composer, dialogs de configuration, templates de layers/bots/conversation. |
| `src/public/app.css` | Styles de l'interface web. Contient aussi des selecteurs herites qui ne correspondent plus tous au HTML actuel. |
| `src/public/app.js` | Frontend complet : etat UI, configuration des layers, presets, conversations, SSE, rendu Markdown minimal, filtrage des contenus internes. |
| `src/server/routes/conversations.js` | Routes CRUD conversations : liste, creation, lecture, suppression. |
| `src/server/runs/runManager.js` | Gestion des runs en memoire : creation, annulation, clients SSE, replay d'evenements, heartbeat, nettoyage TTL. |
| `src/server/retrieval/conversationIndexer.js` | Cree un layer retrieval special pour l'historique des conversations et exclut la conversation courante. |
| `src/server/storage/conversationMarkdownStore.js` | Store conversation Markdown : creation, lecture, append message/checkpoint, statut, suppression, ecritures serialisees par conversation. |
| `src/server/storage/conversationParser.js` | Parse et serialise le format Markdown conversation avec frontmatter et blocs HTML commentes. |
| `src/server/storage/turnContext.js` | Prepare le contexte de tour, extrait le dernier checkpoint, construit le contexte prompt, parse et assainit la sortie arbitre. |

## Donnees locales

| Fichier ou dossier | Utilite |
| --- | --- |
| `.th1nk/presets/layers/66eacb033100ee67bc3229beca152bcb4e8089bdf3255160b778452b63a8a358.json` | Preset utilisateur de layer retrieval nomme `Contexte documentaire`, pointant vers un dossier local de l'utilisateur. |
| `.th1nk/vector-index/*.json` | Index retrieval persistants generes automatiquement. Ce sont des caches, pas du code source. |
| `data/conversations/conv-20260608-135321-51251d57.md` | Conversation sauvegardee. |
| `data/conversations/conv-20260614-163521-6a88d145.md` | Conversation sauvegardee recente. |
| `data/conversations/conv-20260614-163844-93d9a7fa.md` | Conversation sauvegardee recente. Elle contient une ancienne reponse finale avec JSON arbitre brut, issue du bug corrige cote parsing/affichage. |
| `node_modules/` | Dependances installees localement. Non source. |

## Dossier `sandbox`

`sandbox` reproduit presque toute l'arborescence `src`, mais les scripts npm ne l'utilisent pas. Plusieurs fichiers divergent de leur equivalent `src`, donc ce dossier n'est pas une copie fiable.

| Fichier | Utilite observee |
| --- | --- |
| `sandbox/main.js` | Copie inactive du point d'entree web. Diverge de `src/main.js`. |
| `sandbox/dev.js` | Copie inactive du mode dev. Identique a `src/dev.js`. |
| `sandbox/config.js` | Copie inactive de la configuration. Diverge de `src/config.js`. |
| `sandbox/webServer.js` | Copie inactive du serveur HTTP. Identique a `src/webServer.js`. |
| `sandbox/webUi.js` | Copie inactive de l'adaptateur UI serveur. Identique a `src/webUi.js`. |
| `sandbox/debateOrchestrator.js` | Copie inactive de la boucle multi-agent. Diverge de `src/debateOrchestrator.js`. |
| `sandbox/debateState.js` | Copie inactive de l'etat de debat. Diverge de `src/debateState.js`. |
| `sandbox/agents.js` | Copie inactive de la creation d'agents. Diverge de `src/agents.js`. |
| `sandbox/layers.js` | Copie inactive de la normalisation des layers. Diverge de `src/layers.js`. |
| `sandbox/prompts.js` | Copie inactive des prompts. Diverge de `src/prompts.js`. |
| `sandbox/ollamaClient.js` | Copie inactive du client Ollama. Diverge de `src/ollamaClient.js`. |
| `sandbox/retrievalLayer.js` | Copie inactive du retrieval lexical. Identique a `src/retrievalLayer.js`. |
| `sandbox/presetStore.js` | Copie inactive du store de presets. Identique a `src/presetStore.js`. |
| `sandbox/logger.js` | Copie inactive du logger. Diverge de `src/logger.js`. |
| `sandbox/normalize.js` | Copie inactive des helpers de normalisation. Diverge de `src/normalize.js`. |
| `sandbox/sessionInput.js` | Copie inactive du helper terminal. Identique a `src/sessionInput.js`. |
| `sandbox/terminalUi.js` | Copie inactive de l'UI terminal. Identique a `src/terminalUi.js`. |
| `sandbox/public/index.html` | Copie inactive du HTML. Identique a `src/public/index.html`. |
| `sandbox/public/app.css` | Copie inactive du CSS. Identique a `src/public/app.css`. |
| `sandbox/public/app.js` | Copie inactive du frontend. Diverge de `src/public/app.js`. |
| `sandbox/server/routes/conversations.js` | Copie inactive des routes conversations. Diverge de `src/server/routes/conversations.js`. |
| `sandbox/server/runs/runManager.js` | Copie inactive du gestionnaire de runs. Diverge de `src/server/runs/runManager.js`. |
| `sandbox/server/retrieval/conversationIndexer.js` | Copie inactive de l'indexeur historique. Diverge de `src/server/retrieval/conversationIndexer.js`. |
| `sandbox/server/storage/conversationMarkdownStore.js` | Copie inactive du store Markdown. Diverge de `src/server/storage/conversationMarkdownStore.js`. |
| `sandbox/server/storage/conversationParser.js` | Copie inactive du parser Markdown. Diverge de `src/server/storage/conversationParser.js`. |
| `sandbox/server/storage/turnContext.js` | Copie inactive du contexte de tour. Diverge de `src/server/storage/turnContext.js`. |

## Observations de logique

- Je n'ai pas trouve dans `src` de routage semantique base sur des mots comme "comment", "quoi" ou d'autres termes de prompt utilisateur. Le message courant est conserve comme tache courante, avec ajout d'un point final si besoin.
- Les detections `"answerToUser"`, `"checkpoint"` et `"validatedDecisions"` restantes servent a reconnaitre une sortie interne structuree de l'arbitre et a l'empecher d'apparaitre dans la reponse finale. Ce n'est pas une regle d'intention utilisateur.
- Le contrat arbitre reste fragile par nature : le modele doit produire du JSON valide. Le code a maintenant un fallback si le JSON est tronque ou mal forme, mais il manque des tests automatises de regression.
- Le frontend peut lancer une session avec au moins un bot de debat, mais il ne verifie pas qu'un arbitre actif existe. Le backend ne bloque pas non plus ce cas. Si tous les arbitres sont retires/desactives, le run peut finir sans vraie reponse finale.
- `sandbox` est la dette la plus risquee : un humain peut modifier ou lancer la mauvaise copie et obtenir un comportement different.
- `src/public/app.js` est trop gros et concentre trop de responsabilites : API, etat, rendu, SSE, presets, normalisation, Markdown.
- Plusieurs enums et normalisations sont dupliques entre backend et frontend : kinds de messages, statuts, layers, detection de JSON interne.
- Le CSS contient des blocs herites qui ne semblent plus correspondre a l'interface actuelle (`answer-card`, `prompt-bar`, `topbar`, `shell`, etc.).
- Le format Markdown conversation est maison. Il fonctionne pour le format actuel, mais merite des tests car les parseurs YAML/Markdown partiels deviennent vite cassants.

## Plan d'amelioration propose

### Priorite 0 - Stabilite fonctionnelle

1. Supprimer `sandbox` ou le renommer clairement en archive non executable. Si un bac a sable est necessaire, le recreer via script depuis `src` pour eviter les divergences silencieuses.
2. Bloquer les runs sans arbitre actif, ou definir explicitement un mode sans arbitre avec une reponse finale produite autrement. Aujourd'hui, l'application promet une synthese mais peut ne pas en produire.
3. Ajouter des tests unitaires pour `parseArbiterDecision` : JSON valide, `answerToUser` objet/tableau, JSON tronque, checkpoint seul, texte libre, blocs fences.
4. Ajouter un test frontend minimal pour verifier que les textes internes JSON/checkpoint ne s'affichent pas dans `.final-answer`.
5. Ajouter une migration ou une commande de reparation pour les conversations deja sauvegardees avec JSON arbitre visible.

### Priorite 1 - Architecture plus robuste

1. Scinder `src/public/app.js` en modules : API client, etat conversation, SSE, layers/presets, rendu conversation, rendu Markdown.
2. Centraliser les constantes de domaine : `turnKinds`, `statuses`, `layerTypes`, `chatbotPurposes`. Sans build frontend, on peut au minimum generer un fichier partage ou documenter une source canonique.
3. Factoriser les normalisateurs dupliques frontend/backend, ou reduire leur surface pour que le frontend n'ait que la normalisation strictement UI.
4. Rendre la politique retrieval explicite : mode strict qui bloque si un layer retrieval configure n'indexe rien, ou mode souple qui continue avec avertissement visible.
5. Clarifier `terminalUi.js` et `sessionInput.js` : soit supprimer ces modules si le produit est web-only, soit ajouter un vrai script CLI documente.
6. Remplacer ou tester fortement le parser frontmatter/Markdown maison. Le format actuel est simple, mais il porte la persistance principale du produit.

### Priorite 2 - Nettoyage et qualite

1. Nettoyer `app.css` en supprimant les anciens selecteurs non utilises et en gardant uniquement l'interface actuelle.
2. Durcir la verification de chemin dans `serveStatic` avec une fonction dediee qui accepte seulement les fichiers resolus sous `publicDir`.
3. Ajouter un test d'integration HTTP sans Ollama qui couvre creation conversation, lecture, suppression, config, presets.
4. Ajouter un test d'integration run avec client Ollama mocke pour verifier l'enchainement SSE -> persistence -> conversation finale.
5. Rendre le comportement des presets plus clair : soit refuser explicitement les doublons avec message UI, soit permettre l'ecrasement controle.
6. Ajouter une commande `npm run audit:files` ou une doc courte qui liste les fichiers actifs et signale toute divergence future de `sandbox` si le dossier est conserve.

## Conclusion

L'application active est coherente dans son intention : une interface web locale orchestre des agents Ollama, ajoute du contexte documentaire, sauvegarde l'historique en Markdown et expose une reponse finale visible separee du checkpoint interne. Les principaux risques restants ne sont pas des regles lexicales de prompt, mais de l'architecture : copie `sandbox` divergente, frontend monolithique, contrat arbitre JSON insuffisamment teste, et absence de garde-fou quand aucun arbitre n'est actif.
