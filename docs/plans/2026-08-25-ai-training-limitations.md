# Limitations de conception de l'entraînement IA

**Date :** 2026-08-25
**Périmètre :** pipeline d'entraînement IA (`src/lib/server/ai/*`, `scripts/ai/*`)
**Référence :** architecture « AlphaZero-lite » décrite dans `docs/plans/2026-03-14-ai-opponent-design.md`

## Contexte

L'IA est un réseau TFJS (policy + value, `src/lib/server/ai/model.ts`) guidé par MCTS
(`src/lib/server/ai/mcts.ts`) et entraîné hors-ligne à partir de son propre self-play
(`src/lib/server/ai/training.ts`, `scripts/ai/self-play.ts`, `scripts/ai/train-network.ts`).
En pratique l'IA stagne au niveau de son teacher heuristique et ne progresse pas de cycle en
cycle. Ce document documente les 5 principaux choix de conception qui bloquent cette
progression, et les corrections recommandées.

---

## 1. Pas de mémoire d'accumulation (replay buffer) — le plus grave — ✅ résolu

**Symptôme :** l'IA « réapprend zéro » à chaque itération d'entraînement.

**Statut :** résolu — le buffer `artifacts/ai/self-play.json` est désormais **cumulatif** (FIFO).
`scripts/ai/self-play.ts` et `scripts/ai/reanalyse-games.ts` appellent
`appendSamplesNdjson(path, samples, MAX_BUFFER_SAMPLES)` (voir
`scripts/ai/dataset-io.ts`), qui fusionne les nouveaux samples à la fin du buffer, expire les
plus anciens au-delà du plafond (50 k samples par défaut), et réécrit l'en-tête
`totalSamples`. Le flag `--overwrite` restaure l'ancien comportement (dataset entièrement
remplacé), et `scripts/ai/dataset-io.spec.ts` couvre les cas (nouveau buffer, append,
expiration FIFO, migration du format JSON legacy en un seul fichier).

**Cause :**

- `scripts/ai/self-play.ts:31` et `scripts/ai/auto-train.ts:46` **écrasent**
  `artifacts/ai/self-play.json` à chaque lot de self-play.
- `scripts/ai/train-network.ts:230` recharge le checkpoint puis l'entraîne uniquement sur ce
  lot nouveau (~8 jeux × ~64 coups ≈ 500 samples, cf. `training.ts:168-169`).

Le modèle ne peut donc pas accumuler de connaissance : après 2-3 cycles il a oublié
précédemment (catastrophic forgetting), car chaque entraînement ne voit que les ~500 derniers
samples. AlphaZero, en revanche, entretient un buffer croissant de dizaines/centaines de
milliers de positions.

**Correction :** buffer NDJSON accumulé (append) avec un plafond (ex. 20-50 k samples,
échantillonnage du plus récent / le plus ancien) et entraînement multi-epochs dessus, au lieu
d'écraser le dataset.

---

## 2. Policy distillée d'un teacher faible et bruyant

**Symptôme :** la cible de politique est presque du bruit, et rien ne la distingue du
niveau initial.

**Cause :**

- Cible = distribution de visites sur **24 simulations** seulement (`training.ts:102`).
- L'expansion choisit un coup non tenté uniformément au hasard
  (`mcts.ts:384-388`) : avec 15-30 coups légaux, chaque coup ne reçoit que 0-2 visites,
  d'où des labels de policy très bruités.
- Le teacher (MCTS + heuristique, `heuristicScore` en `mcts.ts:252`) n'est pas
  nettement plus fort que l'étudiant : pas de « point fixe » au-dessus du niveau initial.
  La boucle converge donc vers le bruit du teacher faible plutôt que de le dépasser.

AlphaZero génère ses cibles avec des centaines/milliers de simulations par position.

**Correction :** générer les cibles de self-play avec 100+ simulations, et (voir point 4)
ajouter de la diversité avant que les visites ne deviennent stables.

---

## 3. Cible de valeur non discriminante

**Symptôme :** la value head reçoit un signal contradictoire.

**Cause :**

- `finalizeSamples` (`training.ts:153-159`) affecte **+1 ou −1 à tous les coups de la
  partie**, quelle que soit la position ou le moment du coup.
- Un excellent coup joué dans une partie perdue reçoit la cible −1 ; un coup mauvais joué
  dans une partie gagnée reçoit +1.
- Pas de discount, pas de distinction progressif win / loss / draw (les draws comptent 0,
  mais la perte est « étalée » sur l'ensemble des coups perdants).

**Correction :** objectif de value calculé par partie jusqu'à la fin avec discount, ou au
minimum exclure/repondérer les coups joués après que la partie est déjà perdue/gagnée.

---

## 4. Determinisme du self-play (pas de temperature)

**Symptôme :** le dataset manque de diversité de positions.

**Cause :**

- `playSelfPlayGame` (`training.ts:126`) joue toujours le coup le plus visité (argmax),
  sans échantillonnage. Les parties self-play sont quasi déterministes et convergent vers
  les mêmes séquences.
- L'expansion aléatoire (`mcts.ts:386`) n'affecte que l'arbre, pas le coup effectivement
  joué.

AlphaZero sample avec température ≈ 1 en début de partie (décroissante plus tard)
spécifiquement pour maintenir la diversité d'exploration pendant la collecte de données.

**Correction :** lors de la génération des samples, tirer le coup joué selon la
distribution visite (température décroissante), tout en conservant la distribution comme
cible de policy.

---

## 5. Decalage entraînement / jeu réel (train-serve skew)

**Symptôme :** les motifs tactiques les plus fréquents en partie réelle ne passent jamais par
le réseau.

**Cause :**

- À l'exécution, `tacticalSafety: 'enabled'` par défaut : dès que l'adversaire menace un
  gain immédiat, on court-circuite MCTS et le réseau pour une défense heuristique
  (`mcts.ts:358-367`), et les rollouts appliquent un penalty de −20 000
  (`mcts.ts:274-280`).
- En collecte d'entraînement, `tacticalSafety: 'disabled'` (`training.ts:123`), donc le
  réseau « n'est pas confronté » à l'encodage des positions où ce court-circuit s'applique,
  et ne produit pas de politique de contre-attaque cohérente sur ces positions.

Résultat : deux systèmes de décision différents selon le contexte, et le réseau n'apprend
jamais les positions de défense/contre-attaque réellement rencontrées en jeu.

**Correction :** aligner `tacticalSafety` entre collecte et exécution (collecter avec
`enabled`, ou au minimum collecter une part significative des parties de cette façon), pour
que le réseau voie les mêmes positions que celles où il sera interrogé en jeu.

---

## Corrections prioritaires (par ordre de rendement)

1. ~~**Buffer d'accumulation** (point 1)~~ — **résolu**.
2. **Teacher plus fort** : 100+ simulations + température en collecte (points 2 et 4).
3. **Cible de value discriminante** avec discount (point 3).
4. **Split de validation + early stopping** dans `scripts/ai/train-network.ts`, pour éviter
   le sur-apprentissage systématique sur ~500 samples.
5. **Alignement `tacticalSafety`** entre collecte et jeu (point 5).

## Limites connexes (hors périmètre des 5 points)

- Inférence TFJS synchrone par nœud MCTS (`model.ts:118`, `mcts.ts:400`) : très lente, ce
  qui plafonne le nombre de simulations (24 en self-play, 150 en jeu) et donc la qualité du
  teacher.
- Policy head sur les 320 slots fixes sans masking des coups illégaux dans la perte : une
  partie de la masse apprise va vers des indices inutiles.
- BatchNorm (`model.ts:91`) entraînée avec batch 64 puis utilisée avec batch 1 en
  inférence : les statistiques mobiles proviennent d'un très petit jeu de données.
