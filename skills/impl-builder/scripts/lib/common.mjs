// Utilitaires partagés par les scripts du BRD Builder.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, basename, resolve, isAbsolute } from 'node:path';
import yaml from './vendor/js-yaml.mjs';

export const arr = v => (Array.isArray(v) ? v : []);
export const txt = v => (v === undefined || v === null || v === '' ? '—' : String(v));
export const cell = v => txt(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
export const byId = coll => new Map(arr(coll).map(x => [x.id, x]));

// `posee` dit ce qui est arrivé à une QUESTION : chaque fois qu'elle est partie, avec sa date et son
// canal. Le champ vit ici et non dans le catalogue parce que le point d'étape le lit autant que la
// vérification — et le point d'étape existe dans les sept skills, le catalogue dans quatre. Au-delà de
// `REPETITIONS` passages sans réponse, une question cesse d'être une question : voir S120.
export const REPETITIONS = 3;
export const JOUR = /^\d{4}-\d{2}-\d{2}$/;

// `today()` lit l'horloge du monde, SAUF si un script en lecture seule l'a figée par `--today`.
// Pourquoi : un test qui compare un artefact figé à ce que son générateur produit dépendait du JOUR où
// il tournait. Mesuré le 28 novembre 2026 — quatre tests rouges depuis le 20, parce que `IT-2` de
// `exemple/plan/demo` finit ce jour-là et que `S58` s'est mise à mordre, dix jours après le dernier
// commit. Les données de l'exemple n'étaient pas fausses : elles avaient vieilli, et c'est le test qui
// avait tort de lire l'horloge.
// `pinToday` n'est appelée que par les scripts qui LISENT : `lint`, `render-*`, `next-step`, `status`.
// Les scripts qui ÉCRIVENT une date dans un état — `freeze-version`, `choose-path`, `block`, `defect`,
// `record-pr`, `session-capture` — ne l'appellent pas, et c'est la moitié qui compte : aucune date
// inscrite dans un dossier ne peut être forgée par un drapeau de ligne de commande.
let fige = '';
export function pinToday(argv = process.argv) {
  const i = argv.indexOf('--today');
  if (i < 0) return '';
  const v = argv[i + 1] ?? '';
  if (!JOUR.test(v)) fail(`--today attend une date AAAA-MM-JJ, reçu « ${v || '—'} »`, 2);
  fige = v;
  return v;
}
export const today = () => fige || new Date().toISOString().slice(0, 10);
// Deux lectures du même champ : tout ce qui y est écrit, que S119 vérifie un à un, et ce qui COMPTE —
// un passage sans date lisible ne se situe pas dans le temps, donc il ne compte ni pour la répétition
// ni pour l'attente, exactement ce que son constat annonce.
export const passagesPosee = z => arr(z?.posee).filter(x => x && typeof x === 'object');
export const foisPosee = z => passagesPosee(z).filter(x => JOUR.test(String(x.date ?? '').trim()));
export const seuilRepetitions = s => {
  const n = Number(s?.settings?.relance?.repetitions ?? s?.relance?.repetitions ?? REPETITIONS);
  return Number.isFinite(n) && n >= 2 ? n : REPETITIONS;   // à 1, toute question posée serait un constat
};
export const dernierePosee = z => foisPosee(z).map(f => String(f.date ?? '').trim()).filter(Boolean).sort().pop() ?? '';

// Une entrée de la cartographie ne vaut pas forcément UNE personne. Sur le troisième dossier réel,
// SH-04 est « membre(s) du bureau assurant la saisie, non présent(s) au cadrage » : sans nom, et le
// dossier ignore s'ils sont un ou cinq. Le point d'étape annonçait « 3 partie(s) prenante(s)
// entendue(s) sur 4 » — un compte d'ENTRÉES donné pour un compte de personnes. Et la dimension
// `couverture` de la porte de synthèse se déclare en lisant ce compte, donc la mesure fausse ne
// restait pas dans le point d'étape. Deux champs, et une entrée nommée n'a besoin d'aucun des deux :
// `personnes` dit combien l'entrée en vaut, `entendues` combien d'entre elles ont parlé (S122, S123).
export const ecrit = v => v !== undefined && v !== null && String(v).trim() !== '';
// Un champ vide n'est pas un zéro : `Number('')` vaut 0, et une entrée nommée et interrogée comptait
// alors pour zéro personne entendue. Rien d'écrit se lit `null`, jamais 0.
const entier = v => { if (!ecrit(v)) return null; const n = Number(String(v).trim()); return Number.isInteger(n) && n >= 0 ? n : null; };
// Trois états, comme partout ailleurs : un nombre, zéro, ou `null` — non mesuré. Un nom désigne une
// personne, donc une entrée nommée vaut 1 sans rien écrire ; une entrée sans nom ni `personnes` ne
// vaut pas 1 par défaut, elle ne vaut rien de connu, et un total qui l'ignore est un total faux.
export const effectifDe = sh => {
  const n = entier(sh?.personnes);
  if (n !== null && n >= 1) return n;
  if (ecrit(sh?.personnes)) return null;               // écrit, mais illisible : S122 le dit
  return String(sh?.name ?? '').trim() ? 1 : null;
};
export const entendusDe = sh => {
  const k = entier(sh?.entendues);
  if (k !== null) return k;
  if (ecrit(sh?.entendues)) return null;
  if (sh?.status !== 'interrogée') return 0;
  // `interrogée` sur une entrée collective ne dit pas qui a parlé : un statut ne se divise pas.
  return effectifDe(sh) === 1 ? 1 : null;
};
export const effectifs = shs => {
  const l = arr(shs);
  const flou = l.filter(sh => effectifDe(sh) === null);
  const partiels = l.filter(sh => effectifDe(sh) !== null && entendusDe(sh) === null);
  return {
    total: l.reduce((n, sh) => n + (effectifDe(sh) ?? 0), 0),
    entendus: l.reduce((n, sh) => n + (entendusDe(sh) ?? 0), 0),
    flou, partiels, mesure: !flou.length && !partiels.length,
  };
};

export function table(headers, rows) {
  if (rows.length === 0) return '_Aucun élément._\n';
  return [`| ${headers.join(' | ')} |`, `|${headers.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.map(cell).join(' | ')} |`)].join('\n') + '\n';
}
export const list = items => (items.length ? items.map(i => `- ${i}`).join('\n') + '\n' : '_Aucun élément._\n');

export function loadState(path) {
  try {
    return yaml.load(readFileSync(path, 'utf8')) ?? {};
  } catch (e) {
    fail(`Lecture de ${path} impossible : ${e.message}`);
  }
}

export function writeOut(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content.replace(/\n{3,}/g, '\n\n'));
}

// Racine de dépôt attendue : refuse un chemin de fichier. La plupart des scripts prennent un chemin
// d'état (`brd/<slug>/state.yaml`), trois prennent la racine ; l'erreur est naturelle, et elle était
// silencieuse — « Aucune initiative dans ce dépôt », code de sortie 0, sur un dépôt qui en contenait
// trois. Une orientation fausse est pire qu'une absence d'orientation.
export function rootArg(value, usage) {
  const v = value ?? '.';
  if (/\.(ya?ml|json|md)$/i.test(v) || (existsSync(v) && statSync(v).isFile())) {
    fail(`${v} est un fichier, et ce script attend la racine du dépôt — pas un chemin d'état. ${usage}`, 2);
  }
  return v;
}

export function fail(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

// Compare deux versions « majeur.mineur ».
export function cmpVersion(a, b) {
  const [a1, a2] = String(a).split('.').map(Number);
  const [b1, b2] = String(b).split('.').map(Number);
  return a1 - b1 || (a2 || 0) - (b2 || 0);
}

export const shLabel = (state, id) => {
  const s = arr(state.stakeholders).find(x => x.id === id);
  return s ? `${s.name || s.role} (${id})` : txt(id);
};

// La formulation humaine d'un identifiant quelconque : « réduire le temps de traitement (OBJ-03) ».
// Un identifiant ne veut rien dire pour l'utilisateur sans un rappel de ce qu'il désigne, et cette
// formulation NE SE CONVOQUE PAS DE MÉMOIRE — c'est la leçon des décomptes, où le dernier identifiant
// lu comme un total annonçait 15 besoins candidats pour 11. Une glose fausse est pire qu'un
// identifiant nu : l'identifiant nu laisse perplexe, la glose fausse fait croire.
// Chaque collection a son champ définissant, et ils ne portent pas le même nom d'une collection à
// l'autre : `statement` pour un objectif ou une règle, `text` pour un besoin ou un risque, `question`
// pour une zone d'ombre ou une décision, `name` pour une personne.
const DEFINIT = ['name', 'statement', 'text', 'question', 'title', 'role'];
export const label = (state, id, max = 0) => {
  for (const v of Object.values(state ?? {})) {
    if (!Array.isArray(v)) continue;
    const x = v.find(e => e && typeof e === 'object' && e.id === id);
    if (!x) continue;
    const champ = DEFINIT.find(c => String(x[c] ?? '').trim());
    if (!champ) return txt(id);
    let forme = String(x[champ]).replace(/\s+/g, ' ').trim();
    // On ne coupe jamais en plein mot, et on dit qu'on a coupé.
    if (max && forme.length > max) forme = `${forme.slice(0, max).replace(/\s+\S*$/, '')}…`;
    return `${forme} (${id})`;
  }
  return txt(id);
};

export const prLabel = p => ({ must: 'Must', should: 'Should', could: 'Could', wont: "Won't" }[p] ?? 'Non priorisée');
export const PRIORITY_ORDER = ['must', 'should', 'could', 'wont'];

// Le dossier où vit un document, quand il ne porte pas son nom. L'étape 6 a TROIS noms : le dossier
// est `qa/<slug>/`, le document est `test`, et le skill est `test-builder`. Aucune couche ne réconcilie
// les trois — chacune utilise le sien, et c'est cohérent —, mais rien ne le disait : le point d'étape
// affichait « (test) » sur un chemin `qa/…`, et qui cherche `test/<slug>/state.yaml` ne trouve rien.
// Un nom de plus se devine mal ; une table de un se lit.
export const DOSSIER = { test: 'qa' };
export const dossierDe = doc => DOSSIER[doc] ?? doc;

// Phases de chaque document, dans l'ordre. `status.mjs` et `lib/gates.mjs` les affichent et comptent
// leurs portes, `lib/rules.mjs` vérifie qu'une porte franchie a laissé sa trace : la table ne peut donc
// vivre dans aucun des trois. `close` n'y est pas — une opportunité jetée n'est pas une étape de plus —
// mais elle a son nom, et `status.mjs` la nomme comme un terme.
// `test` y est entré tard : l'étape livrait trois fichiers de phase et son état n'avait pas de champ
// `phase`, si bien que la doctrine décrivait un parcours que rien ne situait. `impl` n'y est pas, et
// n'y sera pas : un lot de tâches n'a pas de phase commune, chaque tâche a son statut.
export const PHASES = {
  brd: ['assess', 'discover', 'define', 'govern'], prd: ['frame', 'specify', 'govern'],
  sad: ['explore', 'design', 'govern'], plan: ['slice', 'refine', 'schedule', 'govern', 'review'],
  test: ['prepare', 'execute', 'prove'],
};
export const PHASE_NOM = { assess: 'Assess', discover: 'Discover', define: 'Define', govern: 'Govern',
  frame: 'Frame', specify: 'Specify', explore: 'Explore', design: 'Design', slice: 'Slice',
  refine: 'Refine', schedule: 'Schedule', review: 'Review', close: 'Close',
  prepare: 'Prepare', execute: 'Execute', prove: 'Prove' };
// Les portes qu'il a FALLU franchir pour arriver à la phase courante. Vide si la phase sort de la
// table : une initiative close ne doit pas se faire reprocher des passages qu'elle n'a pas faits.
export function portesFranchies(doc, phase) {
  const phases = PHASES[doc ?? 'brd'] ?? [];
  const rang = phases.indexOf(phase);
  return rang < 0 ? [] : phases.slice(0, rang).map((from, i) => ({ from, to: phases[i + 1] }));
}
export const validated = coll => arr(coll).filter(x => x.status === 'validé');

// ── Intégrité des handoffs ───────────────────────────────────────────────────
// Chaque handoff est écrit avec une empreinte SHA-256 (fichier voisin <nom>.sha256) et les empreintes
// de la version figée dont il est issu : son état (source_state) ET son document (source_doc).
// Sceller les deux est nécessaire : l'état est ce que lisent les scripts, le document est ce que
// relisent et approuvent les personnes. Un document altéré après le gel ne doit pas franchir le col.
// L'étape suivante vérifie le tout avant d'ingérer.

export const sha256 = data => createHash('sha256').update(data).digest('hex');
export const fileSha256 = path => sha256(readFileSync(path));

// Le document figé voisin d'un état figé : versions/v<x.y>/<doc>.md, seul .md du dossier hors CHANGELOG.
// Renvoie '' si le dossier n'est pas lisible ou ne contient pas exactement un document.
export function frozenDocOf(frozenStatePath) {
  try {
    const dir = dirname(frozenStatePath);
    const docs = readdirSync(dir).filter(f => f.endsWith('.md') && f !== 'CHANGELOG.md');
    return docs.length === 1 ? join(dir, docs[0]) : '';
  } catch { return ''; }
}

// Écrit handoff.yaml et handoff.yaml.sha256. `sourceState` = chemin de la version figée (state.yaml).
export function writeHandoff(path, header, payload, sourceState) {
  const sourceDoc = sourceState ? frozenDocOf(sourceState) : '';
  const withIntegrity = { ...payload, integrity: {
    algorithm: 'sha256',
    source_state: sourceState ? fileSha256(sourceState) : '',
    source_doc: sourceDoc ? fileSha256(sourceDoc) : '',
  } };
  const content = `${header}\n${yaml.dump(withIntegrity, { lineWidth: 120 })}`;
  // Écriture brute : un fichier signé ne doit pas être retouché (writeOut normalise les lignes vides).
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  // L'empreinte porte sur le fichier tel qu'il est écrit (writeOut normalise les lignes vides).
  const digest = fileSha256(path);
  writeOut(`${path}.sha256`, `${digest}  ${path.split('/').pop()}\n`);
  return digest;
}

// Vérifie un handoff : empreinte du fichier, et empreinte de la version figée d'origine si elle est encore lisible.
export function verifyHandoff(path, frozenStatePath) {
  const problems = [];
  if (!existsSync(path)) return { ok: false, sha256: '', problems: [`fichier introuvable : ${path}`] };
  const actual = fileSha256(path);
  const side = `${path}.sha256`;
  if (!existsSync(side)) problems.push('empreinte absente (fichier .sha256 manquant) : handoff produit par une version antérieure des scripts, ou altéré');
  else if (readFileSync(side, 'utf8').trim().split(/\s+/)[0] !== actual) problems.push('le handoff a été modifié après sa génération (empreinte différente)');
  // Le caller qui fournit la version figée affirme que le handoff en est issu : l'absence d'empreinte
  // est un problème, pas une raison de sauter le contrôle. Sinon il suffisait de vider source_state.
  if (frozenStatePath && existsSync(frozenStatePath)) {
    const text = readFileSync(path, 'utf8');
    const empreinte = cle => (text.match(new RegExp(`${cle}:\\s*['"]?([0-9a-f]{64})`)) ?? [])[1] ?? '';
    const attenduEtat = empreinte('source_state');
    if (!attenduEtat) problems.push('le handoff ne porte pas l\'empreinte de sa version figée (source_state absent ou vide) : handoff produit par une version antérieure des scripts, ou vidé pour désarmer le contrôle — régénère-le avec build-handoff.mjs');
    else if (fileSha256(frozenStatePath) !== attenduEtat) problems.push('la version figée d\'origine a été modifiée depuis le handoff');
    const docPath = frozenDocOf(frozenStatePath);
    if (docPath) {
      const attenduDoc = empreinte('source_doc');
      if (!attenduDoc) problems.push(`le handoff ne scelle pas le document figé (${basename(docPath)}) : handoff produit par une version antérieure des scripts — régénère-le avec build-handoff.mjs`);
      else if (fileSha256(docPath) !== attenduDoc) problems.push(`le document figé d'origine (${basename(docPath)}) a été modifié depuis le handoff`);
    }
  }
  return { ok: problems.length === 0, sha256: actual, problems };
}

// La racine du projet DÉDUITE DU CHEMIN DE L'ÉTAT, jamais du répertoire courant : un état
// d'initiative vit en `<racine>/<document>/<slug>/state.yaml`, et une version figée en
// `<racine>/<document>/<slug>/versions/<version>/state.yaml`. Le chemin est résolu en absolu d'abord,
// sinon `state.yaml` tout court (lancé depuis le dossier de l'initiative) ne porte pas assez de
// segments pour qu'on les compte.
//
// Pourquoi cette fonction existe : les chemins que l'état enregistre — `source_brd.path`,
// `source_prd.path` — sont relatifs à cette racine, et `ingestedHandoffs` les passait TELS QUELS, donc
// résolus depuis le répertoire courant. Mesuré le 29 novembre 2026 sur `exemple/prd/demo/state.yaml`,
// sans rien y changer : aucun constat depuis la racine du projet, `S53 handoff ingéré introuvable`
// depuis `prd/demo/`. Un contrôle d'intégrité dont le verdict dépend de l'endroit d'où on lance la
// commande ne protège rien — il annonce l'altération quand on se déplace, et se taira le jour où le
// handoff aura vraiment disparu si l'on se tient au bon endroit.
export function racineDepuisEtat(statePath) {
  let d = dirname(resolve(statePath));                                  // <racine>/<document>/<slug>
  if (basename(dirname(d)) === 'versions') d = dirname(dirname(d));     // ou .../versions/<version>
  return dirname(dirname(d));
}

// Les handoffs qu'un état déclare avoir ingérés, vérifiés. Le contrôle vivait dans `lint.mjs`, hors du
// catalogue : `status.mjs` ne pouvait donc pas le faire, et la condition « aucun avertissement » de la
// porte en annonçait moins que le lint — mesuré 27 contre 29 sur un plan dont les handoffs amont ont
// bougé. Deux scripts qui comptent la même chose la comptent au même endroit.
// L'I/O reste ici, `lib/rules.mjs` ne lit aucun fichier : il reçoit le résultat.
// Le chemin AFFICHÉ reste celui que l'état déclare — c'est lui qu'il faudra corriger —, et le chemin
// LU est résolu contre la racine du projet pour le PRD et la conception, contre le dossier de l'état
// pour le plan (c'est là que `refs.yaml` est écrit, et `ingest-handoffs.mjs` y relève des chemins
// relatifs à ce dossier). Dans les deux cas le verdict ne dépend plus que des fichiers.
export function ingestedHandoffs(s, statePath, refs = {}) {
  const d = dirname(statePath);
  const racine = racineDepuisEtat(statePath);
  const sous = (base, p) => (isAbsolute(p) ? p : join(base, p));
  const liste = [];
  if (s?.document === 'prd' && s.source_brd?.path) liste.push([s.source_brd.path, sous(racine, s.source_brd.path), s.source_brd.sha256]);
  if (s?.document === 'sad' && s.source_prd?.path) liste.push([s.source_prd.path, sous(racine, s.source_prd.path), s.source_prd.sha256]);
  if (s?.document === 'plan') for (const k of ['prd', 'sad']) if (refs?.paths?.[k]) liste.push([join(d, refs.paths[k]), sous(d, refs.paths[k]), refs.sha256?.[k]]);
  return liste.map(([path, lu, recorded]) => ({ path, recorded, present: existsSync(lu), ...verifyHandoff(lu) }));
}

// Empreinte d'un état de plan hors approbations de backlog : enregistrer une approbation ne change pas cette empreinte,
// toute autre modification de l'état, si. Utilisée par plan-operations.mjs et vérifiée par backlog-executor.
export function planStateDigest(state) {
  const { governance = {}, ...rest } = state ?? {};
  const { backlog_approvals, ...gov } = governance;
  void backlog_approvals;
  return sha256(JSON.stringify({ ...rest, governance: gov }));
}

// Mention ajoutée en fin de chaque document généré (emprunt à hve-core : seul un humain atteste la relecture).
export function humanReviewFooter(kind = 'document') {
  return `\n---\n\n## Relecture humaine\n\n> Ce ${kind} a été produit avec l'assistance d'une IA, à partir de l'état de session et des sources citées. Il ne remplace ni les entretiens, ni l'observation, ni le jugement des personnes concernées. Il doit être relu par les personnes désignées ; seules les approbations déclarées et enregistrées dans l'état font foi, et aucune n'est déduite de la présence de ce document.\n`;
}

// Estimation grossière du nombre de tokens d'un texte (environ quatre caractères par token en moyenne).
// Sert à surveiller la taille d'un document confié à un agent, pas à facturer : c'est un ordre de grandeur.
export const approxTokens = text => Math.ceil(String(text ?? '').length / 4);
