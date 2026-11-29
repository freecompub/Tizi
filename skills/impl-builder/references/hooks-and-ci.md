# Installer le hook et la porte en CI

## Le plus simple : l'installateur

À la racine de l'archive du SDLC : `node install.mjs --project <dépôt> --target claude|copilot|both`. Il pose le hook pour l'outil choisi, avec le bon format, et l'ajoute au `.gitignore` de `.impl/`.

## À la main

**Claude Code** — dans `.claude/settings.json` du dépôt :

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Edit|Write|MultiEdit|NotebookEdit",
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/skills/impl-builder/scripts/tdd-guard.mjs\"" }] }
    ]
  }
}
```

**GitHub Copilot** (CLI, agent cloud, VS Code) — dans `.github/hooks/tizi.json` :

```json
{
  "version": 1,
  "hooks": {
    "PreToolUse": [{ "type": "command", "command": "node .github/skills/impl-builder/scripts/tdd-guard.mjs", "timeoutSec": 30 }]
  }
}
```

Le nom d'événement en PascalCase (`PreToolUse`) demande à Copilot une charge utile compatible avec Claude Code (champs `tool_name`, `tool_input`, noms d'outils traduits). Le script reconnaît de toute façon les variantes : noms d'outils de Claude, de Copilot (`edit`, `create`, `apply_patch`…) et de VS Code (`create_file`, `replace_string_in_file`…), chemins dans `file_path`, `filePath`, `path` ou dans un correctif. VS Code ignore les filtres `matcher` : le hook est appelé pour chaque outil et filtre lui-même.

Le hook refuse avec le code de sortie 2, la raison sur la sortie d'erreur (Claude Code, VS Code) et en JSON sur la sortie standard (`permissionDecision: "deny"`, Copilot). Sans `impl/config.yaml` au-dessus du répertoire de travail, il laisse tout passer.

**Il ne rend que deux codes de sortie, 0 et 2, et c'est une exigence, pas un détail** : Claude Code traite tout autre code comme une erreur non bloquante et **laisse passer** l'écriture, alors que Copilot refuse l'appel sur toute sortie non nulle. Un plantage ouvrirait donc le garde-fou chez l'un et gèlerait le travail chez l'autre, pour la même situation. Un fichier illisible — configuration, tâche en cours, état, journal des exécutions — se refuse donc explicitement, en nommant le fichier à réparer : on ne laisse pas passer ce qu'on n'a pas pu classer.

**Il s'ancre sur le projet, pas sur le répertoire courant** : la configuration se cherche en remontant depuis le répertoire de travail, et chaque chemin écrit se ramène à ce point d'ancrage avant d'être classé. Le même fichier porte donc le même nom pour le garde-fou, qu'on écrive depuis la racine du dépôt ou depuis un sous-dossier. L'ancrage précédent sur le répertoire courant le désarmait en silence au premier `cd`.

Ajoute `.impl/` au `.gitignore` : c'est l'état local de la tâche en cours.

**Selon l'outil :**
- Copilot CLI et agent cloud : hooks pris en charge. Dans l'agent cloud, le bac à sable est éphémère : le journal `.impl/` disparaît à la fin du travail, seule compte la porte rejouée en CI.
- VS Code : hooks en préversion ; ils peuvent devoir être activés, ou être désactivés par l'organisation.
- Si les deux outils sont installés, Copilot lit aussi `.claude/settings.json` : le hook peut s'exécuter deux fois, avec le même verdict.

## Porte en CI

`install.mjs --ci` génère `tizi-pr-gate.yml` : sur chaque pull request, il trouve la tâche citée (`TK-xxx`) dans le titre ou la branche et rejoue sa porte. Exige le job « Tizi — porte de PR » dans la protection de la branche principale ; `ci-audit.mjs` vérifie que c'est le cas.


Le hook ne protège que les écritures faites par l'agent, et seulement les outils d'édition (une écriture par une commande shell lui échappe). La même porte est rejouée en CI, qui relance elle-même toutes les suites :

```yaml
# .github/workflows/pr-gate.yml (extrait)
- run: node <chemin-du-skill>/scripts/pr-gate.mjs impl/<slug>/state.yaml --task "$TASK_ID" --run
```

L'identifiant de tâche se lit dans le titre ou la branche de la PR (`TK-xxx`). En mode `--run`, la vérification C4 (trace du TDD) n'est pas faite : elle dépend du journal local, qui ne remonte pas en CI. Rends cette vérification obligatoire dans la protection de la branche principale.

## Instructions du dépôt

Quand `impl/config.yaml` change (commandes de test, dossiers des composants), relance `node <chemin-du-skill>/scripts/sync-agent-instructions.mjs .`. En CI, `sync-agent-instructions.mjs . --check` échoue si le bloc est absent ou périmé, ou si un dossier cité n'existe plus.

## Ce que rappelle le hook de début de session

Sans rien modifier et sans jamais bloquer : les sprint reviews dues, les signalements à trier, les
blocages ouverts depuis plus de deux jours, et la **dernière session sans condensé** de chaque
initiative. Ce dernier rappel n'existait que dans `status.mjs` et `/tizi` : il dépendait donc de
l'agent, alors que le début de session est précisément le moment d'une reprise.

## Écrire hors d'une tâche : la dérogation

Dès que `impl/config.yaml` existe, le garde-fou refuse toute écriture de code, de test ou de contrat
hors d'une tâche Tizi. C'est voulu — mais le choix du chemin autorise des changements qui ne passent
pas par une tâche : une coquille sur le chemin « hors Tizi », un correctif d'urgence en production.
Sans issue nommée, le garde-fou interdirait ce que la méthode permet.

L'issue est une **dérogation** : jamais déduite, toujours demandée, motivée, attribuée à une personne,
et bornée dans le temps (une heure par défaut, huit au plus — au-delà, c'est une tâche du plan).

    node scripts/derogation.mjs --par "<nom>" --raison "<raison>" [--minutes 60]
    node scripts/derogation.mjs                      # état courant
    node scripts/derogation.mjs --fermer --par "<nom>"

La trace va dans `.tizi/derogations.jsonl`, **versionné** : une dérogation se relit après coup, avec
sa raison, son auteur et sa durée. Fermer dès que possible ; une dérogation expirée ne protège plus
rien et le garde-fou reprend seul.
