#!/usr/bin/env node
// Hook PreToolUse : autorise ou refuse une écriture de fichier selon la discipline de la tâche en cours.
// Fonctionne avec Claude Code, GitHub Copilot (CLI et agent cloud) et l'agent Copilot de VS Code (lib/agent-io.mjs).
// Entrée : JSON sur stdin. Sortie : code 0 pour autoriser, 2 pour refuser (raison sur stderr et en JSON sur stdout),
// et JAMAIS autre chose — un autre code laisse passer sous Claude Code et refuse tout sous Copilot.
// Règles, pour chaque fichier touché par l'appel :
//   1. chemins toujours autorisés (impl/, .impl/, docs/, reports/) ;
//   2. sans tâche en cours : pas d'écriture de code, de test ni de contrat — sauf dérogation nommée,
//      motivée et datée (derogation.mjs), pour le chemin « hors Tizi » et les correctifs d'urgence ;
//   3. compréhension non validée : pas d'écriture de code, de test ni de contrat ;
//   4. tests : autorisés ;
//   5. contrats : seulement si la tâche cite une opération ;
//   6. code de production : seulement dans le périmètre de la tâche, et seulement si la dernière exécution est rouge
//      (ou pendant une refactorisation ouverte sur du vert).
// VS Code ignore les filtres d'outils (matcher) des hooks : le filtrage se fait donc ici.
import { readFileSync, existsSync } from 'node:fs';
import { relative, isAbsolute, join, resolve, dirname } from 'node:path';
import yaml from './lib/vendor/js-yaml.mjs';
import { matchesAny, toPosix } from './lib/testing.mjs';
import { normalizeHookInput, isWriteTool, writtenPaths, deny } from './lib/agent-io.mjs';
import { PHASES, dossierDe } from './lib/common.mjs';
import { understandingDigest } from './lib/impl.mjs';
import { derogationActive } from './derogation.mjs';

// Le filet, pour tout ce qui n'a pas été prévu : une erreur imprévue sortirait en code 1, et ce code
// n'a pas le même sens chez les deux hôtes (voir plus bas). Elle rend donc le même verdict qu'une
// lecture impossible — un refus qui nomme la panne —, au lieu de laisser l'hôte décider à notre place.
process.on('uncaughtException', e => deny(`[tdd-guard] Écriture refusée : le garde-fou a échoué (${String(e?.message ?? e).split('\n')[0]}). Il refuse plutôt que de laisser passer ce qu'il n'a pas pu vérifier — signale-le, c'est un défaut de Tizi.`));

let raw = {};
try { raw = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
const h = normalizeHookInput(raw);
if (!isWriteTool(h.toolName)) process.exit(0);

// ── Un garde-fou ne doit pas changer d'avis quand on change de dossier ──────────────────────────────
// Tout s'ancrait sur `h.cwd` : `join(h.cwd, 'impl/config.yaml')`. Depuis un sous-répertoire, la
// configuration n'y était pas, et le script sortait en code 0 — « dépôt sans impl-builder, on ne gêne
// rien ». Le garde-fou se désarmait donc tout seul, EN SILENCE, au premier `cd`. Mesuré le
// 29 novembre 2026 sur `exemple/repo` sans rien y changer : `src/api/x.js`, hors du périmètre de la
// tâche en cours, refusé (code 2) depuis la racine du dépôt et AUTORISÉ (code 0) depuis `src/`.
// C'était le constat C1 de l'audit indépendant du 8 novembre.
//
// L'ancre est désormais le plus proche répertoire, en remontant depuis `h.cwd`, qui porte
// `impl/config.yaml` — c'est-à-dire exactement ce que le garde-fou cherche. Pas le dépôt Git : sur un
// dépôt adopté, `impl/` n'est pas forcément à la racine du dépôt, et dans `exemple/repo` il n'y a ni
// `.git` ni `.tizi`. Qui ne trouve rien en remontant n'a pas d'impl-builder, et ne gêne rien.
function racineImpl(depart) {
  for (let d = resolve(depart); ; d = dirname(d)) {
    if (existsSync(join(d, 'impl/config.yaml'))) return d;
    if (dirname(d) === d) return '';
  }
}
const racine = racineImpl(h.cwd);
if (!racine) process.exit(0); // dépôt sans impl-builder : on ne gêne rien

// Les chemins écrits se ramènent à l'ancre, et non au répertoire courant : le même fichier porte le
// même nom pour le garde-fou, d'où qu'on écrive. Un fichier hors de l'ancre n'est pas l'affaire de ce
// projet — on le dit ici, plutôt que de le laisser tomber dans une classification qui ne le connaît pas.
const files = writtenPaths(h.toolInput).map(p => toPosix(relative(racine, isAbsolute(p) ? p : resolve(h.cwd, p))));
if (!files.length) process.exit(0);

// ── Un garde-fou qui plante n'est pas neutre : il change de camp selon l'hôte ───────────────────────
// Claude Code traite tout code de sortie autre que 0 et 2 comme une erreur NON bloquante et laisse
// passer l'écriture ; Copilot refuse l'appel sur toute sortie non nulle (`lib/agent-io.mjs`). Un
// `impl/config.yaml` mal formé sortait donc en code 1 : garde-fou grand ouvert d'un côté, travail gelé
// de l'autre, contre la promesse de verdicts identiques. C'était le constat C2, qui comptait trois
// lectures non protégées — il y en avait QUATRE : la quatrième, le journal des exécutions, ne se
// rencontre qu'avec un chemin dans le périmètre de la tâche, donc après les refus qui précèdent.
// Désormais toute lecture qui peut échouer rend un VERDICT, et c'est un refus : on ne peut pas classer
// ce qu'on n'a pas lu, et un garde-fou se trompe du côté de l'arrêt.
const lire = (chemin, parse, quoi) => {
  try { return parse(readFileSync(chemin, 'utf8')); }
  catch (e) { deny(`[tdd-guard] Écriture refusée : ${quoi} (${chemin}) est illisible — ${String(e.message).split('\n')[0]}. Répare le fichier : le garde-fou ne peut pas classer ce qu'il n'a pas lu, et il ne laisse pas passer ce qu'il n'a pas classé.`); }
};
const cfg = lire(join(racine, 'impl/config.yaml'), t => yaml.load(t), 'la configuration de l\'implémentation') ?? {};
const P = cfg.paths ?? {};
const curPath = join(racine, '.impl/current.json');
const cur = existsSync(curPath) ? lire(curPath, JSON.parse, 'la tâche en cours') : null;
const statePath = cur?.state ? (isAbsolute(cur.state) ? cur.state : join(racine, cur.state)) : '';
const state = statePath && existsSync(statePath) ? lire(statePath, t => yaml.load(t), 'l\'état d\'implémentation') : null;
const task = cur ? (state?.tasks ?? []).find(t => t.id === cur.task) : null;
const derogation = derogationActive(racine);
const runsPath = join(racine, '.impl/runs.jsonl');
const lastRun = () => {
  const runs = existsSync(runsPath) ? lire(runsPath, t => t.split('\n').filter(Boolean).map(l => JSON.parse(l)), 'le journal des exécutions')
    .filter(r => r.task === cur.task && ['unit', 'acceptance', 'contract'].includes(r.suite)) : [];
  return runs.pop();
};

// Les dossiers de Tizi lui-même ne portent jamais de code de production : un état d'initiative, un
// document rendu, un rapport d'audit. Ils passaient par le bas — « ni test, ni contrat, ni production »
// — jusqu'à ce que le refus « périmètre de production vide » soit placé AVANT la classification. Dans un
// dépôt adopté dont la pile n'est reconnue par rien, l'agent du BRD ne pouvait alors plus écrire son
// propre état, et le seul remède offert était une dérogation globale de 60 minutes. Reproduit le
// 8 novembre 2026 (audit indépendant, B3) : code 2 sur `brd/<slug>/state.yaml`. La liste se déduit de
// PHASES pour ne pas se périmer ; `audit/` n'y est pas (un audit n'a pas de phases) et s'ajoute à la main.
const DOSSIERS_TIZI = [...Object.keys(PHASES).map(d => `${dossierDe(d)}/**`), 'audit/**'];

function verdict(path) {
  const no = msg => `[tdd-guard] Écriture refusée sur ${path} : ${msg}`;
  // Hors de l'ancre : ni la configuration ni la tâche ne parlent de ce fichier, et aucun de leurs
  // motifs ne peut le reconnaître. Le dire ici, explicitement, plutôt que de le laisser tomber dans
  // le refus « aucun chemin de code de production » qui précède la classification.
  if (path.startsWith('../')) return '';
  if (matchesAny(path, P.always_allowed ?? ['impl/**', '.impl/**'])) return '';
  // Sauf si la configuration les déclare elle-même comme du code de production : c'est alors un dépôt
  // qui a choisi d'y mettre son application, et le garde-fou reprend son travail normal.
  if (matchesAny(path, DOSSIERS_TIZI) && !matchesAny(path, P.production ?? [])) return '';
  // Un garde-fou qui ne sait pas ce qu'est du code de production ne protège rien, et il le faisait en
  // silence : sans `paths.production`, tout fichier tombe dans « ni test, ni contrat, ni production » et
  // passe. `adopt.mjs` laisse cette liste vide quand il ne reconnaît pas la pile — c'est arrivé sur le
  // dépôt de Tizi lui-même. Une dérogation ouverte reste honorée : quelqu'un a alors pris la décision.
  if (!(P.production ?? []).length && !derogation) {
    return no('impl/config.yaml ne déclare aucun chemin de code de production (paths.production) : le garde-fou ne peut rien classer, donc rien protéger. Renseigne-le — adopt.mjs le laisse vide quand il ne reconnaît pas la pile. Pour écrire malgré tout, ouvre une dérogation tracée : scripts/derogation.mjs --par "<nom>" --raison "<raison>".');
  }
  const isTest = matchesAny(path, P.tests ?? []), isContract = matchesAny(path, P.contracts ?? []), isProd = matchesAny(path, P.production ?? []);
  if (!isTest && !isContract && !isProd) return '';
  // Hors tâche : refus par défaut, sauf dérogation ouverte par une personne, motivée et non expirée.
  // Le chemin « hors Tizi » et les correctifs d'urgence passent par là, et y laissent une trace.
  if (!cur) {
    if (derogation) return '';
    return no('aucune tâche en cours. Lance scripts/start-task.mjs pour prendre une tâche du plan. '
      + 'Si ce changement ne passe pas par une tâche (chemin « hors Tizi », correctif d\'urgence), ouvre une dérogation tracée : '
      + 'scripts/derogation.mjs --par "<nom>" --raison "<raison>".');
  }
  // Un état d'implémentation disparu n'est pas une compréhension non validée : le dire tel quel.
  if (!state) return no(`l'état d'implémentation est introuvable (${cur.state}) alors que ${cur.task} est en cours. Rétablis-le, ou reprends une tâche avec scripts/start-task.mjs.`);
  if (!task) return no(`${cur.task} ne figure pas dans ${cur.state} : état incohérent. Reprends une tâche avec scripts/start-task.mjs.`);
  if (!task?.understanding?.approved_by) return no(`la compréhension de ${cur.task} n'est pas validée. Reformule la tâche, pose tes questions, et fais valider avant d'écrire du code ou des tests.`);
  if (task.understanding.approved_digest && task.understanding.approved_digest !== understandingDigest(task.understanding)) return no(`la compréhension de ${cur.task} a été modifiée après sa validation. Fais valider la nouvelle version (approve-understanding.mjs) avant d'écrire.`);
  if (task.status === 'fusionnee') return no(`${cur.task} est déjà fusionnée : son travail est terminé. Prends la tâche suivante avec scripts/start-task.mjs (record-pr.mjs --fusionnee libère la tâche en cours).`);
  if (['bloquee', 'en_revue'].includes(task.status)) return no(`${cur.task} est ${task.status} : aucune écriture.`);
  if (isTest) return '';
  if (isContract) return cur.contracts_allowed ? '' : no(`${cur.task} ne cite aucune opération de contrat. Modifier un contrat exige une décision de conception : arrête-toi et pose la question.`);
  if (!matchesAny(path, cur.allowed_paths ?? [])) return no(`hors du périmètre de ${cur.task} (${(cur.allowed_paths ?? []).join(', ') || 'aucun chemin'}). Si ce fichier doit changer, c'est une question pour le plan ou la conception.`);
  if (cur.refactor) return '';
  const last = lastRun();
  if (!last) return no('aucun test exécuté pour cette tâche. Écris d\'abord un test qui échoue, puis lance scripts/run-tests.mjs --suite unit --expect red.');
  if (!last.failed) return no('la dernière exécution est verte. En TDD, le code de production ne s\'écrit que pour faire passer un test en échec : écris le prochain test (puis run-tests.mjs), ou ouvre une refactorisation avec tdd-phase.mjs refactor.');
  return '';
}

for (const f of files) { const v = verdict(f); if (v) deny(v); }
process.exit(0);
