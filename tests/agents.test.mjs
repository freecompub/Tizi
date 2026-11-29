// Ce qui tourne autour des agents : garde-fou TDD (Claude Code, Copilot, VS Code), capture de sessions,
// installation, revue de code, portes de PR et de release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, cpSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { FIX, ROOT, node, run, sandbox, script, tempDir } from './helpers.mjs';
import yaml from '../skills/brd-builder/scripts/lib/vendor/js-yaml.mjs';

const guard = (repo, payload) => node(script('impl-builder', 'tdd-guard.mjs'), [], { cwd: repo, input: JSON.stringify({ cwd: repo, ...payload }) });
test('garde-fou TDD : mêmes verdicts quel que soit l\'outil', () => {
  const repo = join(sandbox(), 'repo');
  const cases = [
    ['Claude Code, code de production sur du vert', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'src/completude/index.js') } }, 2],
    ['Copilot camelCase', { toolName: 'edit', toolArgs: { path: 'src/completude/index.js' } }, 2],
    ['Copilot, arguments en texte JSON', { toolName: 'create', toolArgs: JSON.stringify({ path: 'src/completude/x.js' }) }, 2],
    ['VS Code', { tool_name: 'replace_string_in_file', tool_input: { filePath: 'src/completude/index.js' } }, 2],
    ['écriture d\'un test', { tool_name: 'create_file', tool_input: { filePath: 'test/unit/b.test.js' } }, 0],
    ['correctif touchant un fichier hors périmètre', { toolName: 'apply_patch', toolArgs: { input: '*** Begin Patch\n*** Update File: test/unit/b.test.js\n*** Update File: src/facturation/t.js\n*** End Patch' } }, 2],
    ['lecture', { toolName: 'view', toolArgs: { path: 'src/completude/index.js' } }, 0],
  ];
  for (const [label, payload, expected] of cases) {
    const r = guard(repo, payload);
    assert.equal(r.code, expected, `${label} : code ${r.code}, attendu ${expected}`);
    if (expected === 2) {
      const o = JSON.parse(r.out);
      assert.equal(o.permissionDecision, 'deny'); assert.equal(o.hookSpecificOutput.permissionDecision, 'deny'); assert.match(r.err, /tdd-guard/);
    }
  }
});

// `adopt.mjs` laisse `paths.production` vide quand il ne reconnaît pas la pile — c'est arrivé sur le
// dépôt de Tizi lui-même. Le garde-fou classait alors chaque fichier comme « ni test, ni contrat, ni
// production » et laissait tout passer, en silence. Un garde-fou qui ne peut rien classer doit le dire.
test('garde-fou TDD : sans périmètre de production, il refuse au lieu de laisser passer', () => {
  const repo = join(sandbox(), 'repo');
  const cfgPath = join(repo, 'impl/config.yaml');
  const avant = readFileSync(cfgPath, 'utf8');
  writeFileSync(cfgPath, avant.replace('production: ["src/**"]', 'production: []'));
  const r = guard(repo, { tool_name: 'create_file', tool_input: { filePath: 'test/unit/b.test.js' } });
  assert.equal(r.code, 2, 'un périmètre de production vide laisse encore passer');
  assert.match(r.err, /aucun chemin de code de production/);
  assert.match(r.err, /derogation\.mjs/, 'le message ne dit pas comment écrire malgré tout');
  // Ce qui est toujours autorisé le reste : le garde-fou ne bloque pas l'état de la tâche.
  assert.equal(guard(repo, { tool_name: 'create_file', tool_input: { filePath: 'impl/demo/state.yaml' } }).code, 0);
  // Et surtout : les dossiers de Tizi lui-même ne sont pas du code de production. Ce refus était placé
  // avant la classification, donc dans un dépôt adopté dont la pile n'est pas reconnue, l'agent du BRD
  // ne pouvait plus écrire son propre état — l'amont entier gelé par un garde-fou de code (B3 de l'audit
  // indépendant du 8 novembre 2026, reproduit par exécution avant d'être corrigé).
  for (const f of ['brd/demo/state.yaml', 'prd/demo/state.yaml', 'sad/demo/state.yaml', 'plan/demo/state.yaml', 'qa/demo/state.yaml', 'audit/externe/state.yaml'])
    assert.equal(guard(repo, { tool_name: 'create_file', tool_input: { filePath: f } }).code, 0, `${f} refusé : le garde-fou gèle l'amont`);
  // Ce qui n'est pas un dossier de Tizi reste refusé : le constat d'origine tient toujours.
  assert.equal(guard(repo, { tool_name: 'create_file', tool_input: { filePath: 'src/app.js' } }).code, 2);
  writeFileSync(cfgPath, avant);

  // Un dépôt qui déclare un dossier de Tizi comme son code de production reprend la main : le
  // contournement est conditionnel, il n'ouvre pas un trou permanent.
  writeFileSync(cfgPath, avant.replace('production: ["src/**"]', 'production: ["plan/**"]'));
  assert.equal(guard(repo, { tool_name: 'create_file', tool_input: { filePath: 'plan/demo/state.yaml' } }).code, 2,
    'déclaré comme production, donc gardé');
  assert.equal(guard(repo, { tool_name: 'create_file', tool_input: { filePath: 'brd/demo/state.yaml' } }).code, 0);
  writeFileSync(cfgPath, avant);
});

test('capture de session : transcriptions Claude Code et Copilot', () => {
  const dir = tempDir('tizi-sess');
  const cap = (payload, env) => node(script('brd-builder', 'session-capture.mjs'), [], { cwd: dir, input: JSON.stringify({ cwd: dir, ...payload }), env });
  // Le faux jeton est fabriqué à l'exécution : un fichier versionné qui en contiendrait un serait bloqué par la protection contre les secrets de GitHub.
  const fakeToken = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
  const transcript = join(dir, 'claude-transcript.jsonl');
  writeFileSync(transcript, readFileSync(join(FIX, 'claude-transcript.jsonl'), 'utf8').replace('__JETON_FACTICE__', fakeToken));
  assert.equal(cap({ session_id: 'aaaaaaaa-1', transcript_path: transcript, hook_event_name: 'Stop' }).code, 0);
  const home = tempDir('copilot');
  mkdirSync(join(home, 'session-state', 'bbbbbbbb-2'), { recursive: true });
  cpSync(join(FIX, 'copilot-events.jsonl'), join(home, 'session-state', 'bbbbbbbb-2', 'events.jsonl'));
  assert.equal(cap({ hook_event_name: 'SessionEnd', session_id: 'bbbbbbbb-2' }, { COPILOT_HOME: home }).code, 0, 'fin de session Copilot sans chemin');
  const files = readdirSync(join(dir, '.tizi/sessions'));
  const extracts = files.filter(f => f.endsWith('.extrait.md')).map(f => readFileSync(join(dir, '.tizi/sessions', f), 'utf8'));
  assert.equal(extracts.length, 2);
  const all = extracts.join('\n') + files.filter(f => f.endsWith('.jsonl')).map(f => readFileSync(join(dir, '.tizi/sessions', f), 'utf8')).join('\n');
  assert.doesNotMatch(all, /ghp_[A-Za-z0-9]{20,}/, 'jeton non masqué');
  assert.match(all, /agents du soir/); assert.match(all, /Chloé n'a pas répondu/);

  // Une question posée par l'outil de questions de l'hôte n'est pas dans le texte de l'assistant :
  // elle est dans l'appel. Sans la lire là, l'extrait gardait les réponses et perdait les questions.
  const claude = extracts.find(e => e.includes('agents du soir'));
  assert.match(claude, /règle écrite, ou une habitude/, 'question posée par l\'outil perdue');
  assert.match(claude, /propositions : Règle écrite · Habitude/, 'réponses proposées perdues');
  // Un appel porte jusqu'à quatre questions et ne renvoie qu'un résultat — mais ce résultat nomme
  // chaque question avec sa réponse. Recopier le résultat brut donnait une « réponse » qui était une
  // phrase de service en anglais contenant la question déjà écrite au-dessus, et la réponse de la
  // deuxième question n'était lisible nulle part.
  assert.match(claude, /habitude de l'équipe du soir \?.*\n\s+\*\*Réponse\*\* : Habitude$/m, 'réponse non rattachée à sa question');
  assert.match(claude, /ne sont pas d'accord \?.*\n\s+\*\*Réponse\*\* : Le responsable qualité$/m, 'la deuxième réponse de l\'appel est perdue');
  assert.doesNotMatch(claude, /Your questions have been answered/, 'phrase de service de l\'hôte recopiée telle quelle');

  // Les écritures faites au shell ne passent par aucun outil d'écriture : sur le premier dossier réel,
  // huit fichiers avaient été créés et l'extrait affichait « Fichiers modifiés : _Aucun._ ».
  const fichiers = claude.split('## Fichiers modifiés')[1].split('##')[0];
  assert.match(fichiers, /guide-SH-03\.md/, 'écriture par redirection perdue');
  assert.match(fichiers, /commande\(s\) de shell lancée\(s\)/, 'écritures non traçables du shell passées sous silence');
  assert.doesNotMatch(fichiers, /_Aucun\._/);

  // Une notification de tâche arrive par le canal « utilisateur » : ce n'est pas une parole.
  assert.doesNotMatch(claude, /task-notification/, 'enveloppe de l\'hôte comptée comme parole');

  // Les questions en texte libre sortent sans leur markdown, chacune avec ce qu'elle a reçu, et un
  // message qui en porte plusieurs est signalé : une question ouverte se pose seule.
  const libres = claude.split('### En texte libre')[1].split('##')[0];
  assert.match(libres, /- Et pour finir : qu'est-ce qui change/, 'markdown non retiré');
  assert.match(libres, /- Et qui s'en aperçoit le premier \?/, 'citation non nettoyée');
  // Aucune n'a reçu de réponse dans cette transcription, et chacune le dit : le numéro de tour ne sort
  // plus de l'extrait — il comptait les réponses de l'agent, que le document ne numérote pas.
  assert.doesNotMatch(libres, /\(tour \d+\)/, 'le numéro de tour de l\'agent désigne une échelle absente du document');
  assert.equal(libres.match(/_Sans réponse : fin de session/g)?.length, 4, 'une question sans réponse ne dit pas qu\'elle n\'en a pas');
  assert.match(claude, /message\(s\) de l'agent portent plus d'une question en texte libre/, 'questions ouvertes groupées non signalées');
  // Côté Copilot, aucun événement ne relie un résultat à son appel : la question est conservée, sa
  // réponse ne l'est pas. Mieux vaut une question sans réponse qu'une réponse sans question.
  const copilot = extracts.find(e => e.includes('US-002'));
  assert.match(copilot, /passe-t-elle en « bon »/, 'question posée par l\'outil Copilot perdue');
  assert.match(copilot, /propositions : Oui, version bon · Non, on la reporte/);

  // Et une question à laquelle il a été répondu n'est plus en suspens.
  const suspens = claude.split('## Questions en suspens')[1] ?? '';
  assert.doesNotMatch(suspens, /règle écrite, ou une habitude/, 'question répondue laissée en suspens');
  assert.doesNotMatch(extracts.join('\n'), /\(sous-agent|à ignorer\)/, 'message de sous-agent repris dans un extrait');
});

// Trois détails de l'extrait, vus sur le premier dossier réel : une dernière réponse coupée en plein
// mot (« **cette se ») sans rien dire de ce qui manquait, un rappel système compté comme parole, et un
// résultat de l'outil de questions que l'hôte ne nomme pas — où mieux vaut garder la phrase brute que
// perdre la réponse.
test('extrait de session : troncature annoncée, enveloppes écartées, réponse non nommée conservée', async () => {
  const { readTranscript, buildExtract } = await import('../skills/brd-builder/scripts/lib/sessions.mjs');
  const dir = tempDir('tizi-extrait');
  const t = join(dir, 's.jsonl');
  const longue = `Fin de la phase Discover sur brd/demo.\n\n${'Un paragraphe de contexte qui tient dans la ligne. '.repeat(90)}\nDernier mot coupable`;
  writeFileSync(t, [
    { type: 'user', timestamp: '2026-11-02T08:00:00Z', message: { role: 'user', content: 'On reprend brd/demo.' } },
    { type: 'user', timestamp: '2026-11-02T08:00:01Z', message: { role: 'user', content: '<system-reminder>\nCeci est un rappel, pas une parole.\n</system-reminder>' } },
    { type: 'assistant', timestamp: '2026-11-02T08:01:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'z1', name: 'AskUserQuestion', input: { questions: [{ question: 'On fige la version ?', options: [{ label: 'Oui' }, { label: 'Pas encore' }] }] } }] } },
    { type: 'user', timestamp: '2026-11-02T08:02:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'z1', content: 'Pas encore' }] } },
    { type: 'assistant', timestamp: '2026-11-02T08:03:00Z', message: { role: 'assistant', content: [{ type: 'text', text: longue }] } },
  ].map(e => JSON.stringify(e)).join('\n'));

  const md = buildExtract(readTranscript(t), { date: '2026-11-02', session: 'zzzz', initiatives: ['brd/demo'], event: 'Stop' });
  assert.match(md, /1 message\(s\) de l'utilisateur/, 'le rappel système est compté comme parole');
  assert.doesNotMatch(md, /pas une parole/, 'le rappel système est recopié mot pour mot');
  const derniere = md.split("## Dernière réponse de l'assistant")[1].split('## Questions en suspens')[0];
  assert.match(derniere, /caractère\(s\) de plus dans la transcription/, 'troncature silencieuse');
  assert.doesNotMatch(derniere, /Un paragraphe de contexte qui tient dans la lig$/m, 'coupe en plein mot');
  // L'hôte n'a pas nommé la question dans son résultat : la réponse est gardée au niveau de l'appel.
  assert.match(md, /\*\*Réponse\*\* : Pas encore/, 'réponse non nommée par l\'hôte perdue');
});

// Le condensé se cherche SUR LE DISQUE. L'ancien champ `condensed` ne s'écrit plus — il ne pouvait que
// mentir : écrit par la capture, qui cherchait le fichier dans son répertoire courant, il valait `''`
// dès que ce répertoire n'était pas la racine, et trois outils demandaient alors de rédiger un condensé
// qui existait déjà. Un index ancien qui le porte encore reste lu, pour ne pas casser ce qui est écrit.
test('condensé : cherché sur le disque ; l\'ancien champ d\'index reste lu', async () => {
  const { condenseOf } = await import('../skills/brd-builder/scripts/lib/sessions.mjs');
  const dir = tempDir('tizi-cond');
  mkdirSync(join(dir, '.tizi/sessions'), { recursive: true });
  const entree = { session: 'abcd1234', started: '2026-11-03T08:00:00.000Z', condensed: '' };
  assert.equal(condenseOf(entree, dir), '', 'rien sur le disque, rien à annoncer');
  writeFileSync(join(dir, '.tizi/sessions/2026-11-03-abcd1234.condense.md'), '# Condensé\n');
  assert.equal(condenseOf(entree, dir), '.tizi/sessions/2026-11-03-abcd1234.condense.md', 'condensé sur le disque ignoré parce que l\'index est périmé');
  // Un champ renseigné reste prioritaire, et un champ qui pointe vers un fichier absent ne vaut rien.
  assert.equal(condenseOf({ ...entree, condensed: '.tizi/sessions/ailleurs.md' }, dir), '.tizi/sessions/2026-11-03-abcd1234.condense.md');
});

for (const target of ['claude', 'copilot', 'both']) test(`installation : cible ${target}, idempotente`, () => {
  const proj = tempDir(`tizi-inst-${target}`);
  assert.equal(node(join(ROOT, 'install.mjs'), ['--project', proj, '--target', target]).code, 0);
  const skillsDir = target === 'copilot' ? '.github/skills' : '.claude/skills';
  assert.ok(existsSync(join(proj, skillsDir, 'brd-builder', 'SKILL.md')));
  if (target !== 'copilot') assert.ok(existsSync(join(proj, '.claude/settings.json')) && existsSync(join(proj, '.claude/agents/review-functional.md')));
  if (target !== 'claude') assert.ok(existsSync(join(proj, '.github/hooks/tizi.json')) && existsSync(join(proj, '.github/agents/finding-verifier.agent.md')));
  node(join(ROOT, 'install.mjs'), ['--project', proj, '--target', target]);
  // Réinstaller ne doit rien dupliquer. Ce test comptait les ENTRÉES par événement, et une seule par
  // événement était la même chose tant qu'un seul script y était branché. Depuis que la fin de tour
  // porte la capture de session ET le garde-fou de répétition, compter les entrées interdirait ce qui
  // est voulu : c'est la commande qui ne doit pas apparaître deux fois.
  //
  // Et les DEUX cibles sont vérifiées au contenu, pas seulement Claude. Le défaut que ça rattrape :
  // l'installation `--target copilot` dans un dépôt écrit ses hooks par un TROISIÈME chemin — ni le
  // plugin, ni `.claude/settings.json` — et il avait été oublié en branchant le garde-fou. Le test ne
  // regardait là que l'existence du fichier : il est passé au vert sur un hook absent.
  const fichiers = [
    ...(target !== 'copilot' ? [['.claude/settings.json', c => c.hooks]] : []),
    ...(target !== 'claude' ? [['.github/hooks/tizi.json', c => c.hooks]] : []),
  ];
  for (const [chemin, dedans] of fichiers) {
    const hooks = dedans(JSON.parse(readFileSync(join(proj, chemin), 'utf8')));
    const commandesDe = l => (Array.isArray(l) ? l : [l]).flatMap(e => e.hooks ?? [e]).map(h => h.command);
    for (const [evenement, l] of Object.entries(hooks)) {
      const commandes = commandesDe(l);
      assert.equal(new Set(commandes).size, commandes.length, `${chemin} : entrée de hook dupliquée sur ${evenement} : ${commandes.join(' · ')}`);
    }
    const finDeTour = commandesDe(hooks.Stop ?? []);
    assert.equal(finDeTour.length, 2, `${chemin} : la fin de tour porte la capture de session et le garde-fou de répétition`);
    assert.ok(finDeTour.some(c => c.includes('session-capture.mjs')) && finDeTour.some(c => c.includes('question-guard.mjs')), `${chemin} : ${finDeTour.join(' · ')}`);
  }
  const ignore = readFileSync(join(proj, '.gitignore'), 'utf8').split('\n');
  assert.equal(ignore.filter(l => l === '.impl/').length, 1);
  // Les rapports de test sont une sortie locale régénérée : lancer les suites ne doit pas salir l'arbre.
  assert.ok(ignore.includes('reports/'), 'reports/ n\'est pas ignoré : lancer les tests laisse un fichier non suivi');
});

test('portes de PR et de release ouvertes sur l\'exemple', () => {
  const repo = join(sandbox(), 'repo');
  assert.equal(node(script('impl-builder', 'pr-gate.mjs'), ['impl/demo/state.yaml', '--task', 'TK-002'], { cwd: repo }).code, 0);
  assert.equal(node(script('test-builder', 'release-matrix.mjs'), ['qa/demo/state.yaml'], { cwd: repo }).code, 0);
});

const hasGit = run('git', ['--version']).code === 0;
test('revue de code : vérification adversariale, confiance retirée, revue périmée', { skip: !hasGit && 'git absent' }, () => {
  const repo = join(sandbox(), 'repo');
  const g = (...a) => run('git', a, { cwd: repo });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); writeFileSync(join(repo, '.gitignore'), '.impl/\nreports/\n'); g('add', '-A'); g('commit', '-qm', 'base'); g('branch', '-M', 'main');
  writeFileSync(join(repo, 'src/completude/index.js'), readFileSync(join(repo, 'src/completude/index.js'), 'utf8') + 'export const jeton = r => r.headers.authorization?.split(" ")[1];\n');
  const ctx = node(script('impl-builder', 'review-context.mjs'), ['impl/demo/state.yaml', '--task', 'TK-002', '--base', 'main'], { cwd: repo });
  assert.equal(ctx.code, 0, ctx.err); assert.match(ctx.out, /authentification/); assert.match(ctx.out, /review-claims/);
  assert.ok(existsSync(join(repo, 'impl/demo/review/TK-002/claims.md')), 'fichier d\'affirmations préparé');
  const D = join(repo, 'impl/demo/review/TK-002');
  mkdirSync(join(D, 'findings'), { recursive: true });
  cpSync(join(FIX, 'review-functional.yaml'), join(D, 'findings/functional.yaml')); cpSync(join(FIX, 'review-security.yaml'), join(D, 'findings/security.yaml'));
  const merge = () => node(script('impl-builder', 'review-merge.mjs'), ['impl/demo/state.yaml', '--task', 'TK-002'], { cwd: repo });
  assert.match(merge().out, /vérification incomplète/);
  cpSync(join(FIX, 'review-verifications.yaml'), join(D, 'verifications.yaml'));
  const m = merge();
  assert.match(m.out, /corrections requises — 2 constat\(s\) retenu\(s\) dont 1 bloquant\(s\), 1 réfuté\(s\), 0 non vérifié\(s\), 1 rejeté\(s\) pour forme, 2 mention\(s\) de confiance retirée\(s\)/);
  const report = readFileSync(join(D, 'review.md'), 'utf8');
  assert.doesNotMatch(report, /0\.9|confiance élevée/, 'valeur de confiance restée dans le rapport');
  assert.match(report, /Mentions de confiance retirées/);
  assert.match(merge().out, /corrections requises/, 'relancer la fusion ne doit pas rendre la revue périmée');
  writeFileSync(join(repo, 'src/completude/index.js'), readFileSync(join(repo, 'src/completude/index.js'), 'utf8') + '// modif\n');
  assert.match(merge().err, /périmée/);
});

// L'index des sessions était un fichier unique, versionné, réécrit à chaque tour par chaque
// développeur : deux personnes travaillant le même jour obtenaient un conflit Git sur un fichier que
// personne ne modifie à la main. Un fichier par session : il n'y a plus rien à fusionner.
test('index des sessions : un fichier par session, aucun écrivain partagé', () => {
  const dir = tempDir('tizi-idx');
  const cap = (id, at) => {
    const t = join(dir, `${id}.jsonl`);
    writeFileSync(t, `${JSON.stringify({ type: 'user', message: { content: 'On reprend plan/demo.' }, timestamp: at })}\n`);
    return node(script('brd-builder', 'session-capture.mjs'), [], { cwd: dir, input: JSON.stringify({ cwd: dir, session_id: id, transcript_path: t, hook_event_name: 'Stop' }) });
  };

  // Un index historique en un seul fichier reste lu, mais plus jamais réécrit.
  mkdirSync(join(dir, '.tizi/sessions'), { recursive: true });
  const legacy = join(dir, '.tizi/sessions/index.yaml');
  writeFileSync(legacy, 'sessions:\n  - session: ancienne\n    ended: "2026-01-01T00:00:00Z"\n    initiatives: [plan/demo]\n');
  const avant = readFileSync(legacy, 'utf8');

  assert.equal(cap('aaaa1111', '2026-10-30T09:00:00.000Z').code, 0);
  assert.equal(cap('bbbb2222', '2026-10-30T10:00:00.000Z').code, 0);

  const propres = readdirSync(join(dir, '.tizi/sessions')).filter(f => f.endsWith('.index.yaml'));
  assert.equal(propres.length, 2, 'une entrée d\'index par session');
  assert.equal(readFileSync(legacy, 'utf8'), avant, 'l\'index historique ne doit plus être réécrit');

  // Les lecteurs voient l'ensemble : l'historique et les deux nouvelles.
  const r = node(script('brd-builder', 'status.mjs'), ['plan/demo/state.yaml'], { cwd: dir });
  assert.ok(r.code !== null);
  const vues = propres.map(f => readFileSync(join(dir, '.tizi/sessions', f), 'utf8'));
  assert.ok(vues.every(v => /^session: /m.test(v)), 'chaque fichier porte une seule session');
  assert.equal(new Set(vues.map(v => v.match(/^session: (.*)$/m)[1])).size, 2, 'deux sessions distinctes');
});

// Au deuxième dossier réel, 51 des 52 questions en texte libre ne nommaient personne, et la
// cinquante-deuxième parlait de Dédé à la troisième personne alors qu'il était dans la pièce. Quatre
// tours de l'utilisateur sont partis à dire qui avait dit quoi. L'extrait comptait déjà les lots de
// questions ; il ne voyait pas celles qui n'étaient adressées à personne.
test('extrait de session : les questions adressées à personne sont comptées', async () => {
  const { readTranscript, buildExtract, namesIn } = await import('../skills/brd-builder/scripts/lib/sessions.mjs');
  const dir = tempDir('tizi-adresse');
  mkdirSync(join(dir, 'brd', 'demo'), { recursive: true });
  writeFileSync(join(dir, 'brd', 'demo', 'state.yaml'), 'stakeholders:\n  - { id: SH-01, name: "Samir" }\n  - { id: SH-02, name: "Dédé" }\n  - { id: SH-03, name: "Tom" }\n');
  const personnes = namesIn(['brd/demo'], dir);
  assert.deepEqual(personnes, ['Samir', 'Dédé', 'Tom']);
  const t = join(dir, 's.jsonl');
  writeFileSync(t, [
    { type: 'user', timestamp: '2026-11-02T08:00:00Z', message: { role: 'user', content: 'On reprend brd/demo.' } },
    { type: 'assistant', timestamp: '2026-11-02T08:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Qu\'est-ce que tu as fait pour retrouver son dossier, et où l\'as-tu retrouvé ?' }] } },
    { type: 'assistant', timestamp: '2026-11-02T08:02:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Dédé, à quoi verras-tu que le problème est résolu ?' }] } },
  ].map(e => JSON.stringify(e)).join('\n'));
  const md = buildExtract(readTranscript(t), { date: '2026-11-02', session: 'yyyy', initiatives: ['brd/demo'], event: 'Stop', personnes });
  assert.match(md, /1 question\(s\) sur 2 ne nomment personne/, 'les questions adressées à personne ne sont pas comptées');
  assert.match(md, /Samir, Dédé, Tom/, 'les personnes connues ne sont pas nommées dans le constat');
  // Seul à répondre, on n'a pas besoin d'être nommé : la mesure n'a de sens qu'à partir de deux voix.
  const seul = buildExtract(readTranscript(t), { date: '2026-11-02', session: 'yyyy', initiatives: ['brd/demo'], event: 'Stop', personnes: ['Samir'] });
  assert.doesNotMatch(seul, /ne nomment personne/, 'la mesure se déclenche sur une seule personne connue');

  // Et une question ne porte pas d'identifiant : on doit pouvoir le retirer sans rien perdre, donc il
  // n'avait rien à y faire. Vu sur un dossier réel : « ZO-003 — « directeur » de quoi : une école, une
  // association, les deux ? » — l'identifiant ne cite rien, ne glose rien, et annonce un champ à
  // remplir. Le renvoi en fin d'AFFIRMATION reste utile, et n'est pas compté ici : on ne regarde que
  // les questions posées.
  const avec = join(dir, 'q.jsonl');
  writeFileSync(avec, [
    { type: 'user', timestamp: '2026-11-02T08:00:00Z', message: { role: 'user', content: 'On reprend brd/demo.' } },
    { type: 'assistant', timestamp: '2026-11-02T08:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ZO-003 — « directeur » de quoi : une école, une association, les deux ?' }] } },
    { type: 'assistant', timestamp: '2026-11-02T08:02:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Dédé, à quoi verras-tu que le problème est résolu ?' }] } },
  ].map(e => JSON.stringify(e)).join('\n'));
  const md2 = buildExtract(readTranscript(avec), { date: '2026-11-02', session: 'xxxx', initiatives: ['brd/demo'], event: 'Stop', personnes });
  assert.match(md2, /1 question\(s\) sur 2 portent un identifiant/, 'les questions qui portent un identifiant ne sont pas comptées');
  assert.match(md2, /ZO-003/, 'le constat ne montre pas la question en cause');
});

// Le magasin de sessions suivait le répertoire courant. Un `cd` de l'agent dans un dossier
// d'initiative pendant la session y créait un SECOND magasin, et chaque capture n'en mettait à jour
// qu'un : sur le deuxième dossier réel, la même session existait deux fois, à 2 h 26 et onze messages
// d'écart, en alternance — donc aucune des deux copies n'était fiable. Aucun test ne lançait la
// capture depuis un sous-répertoire : tous partaient de la racine, et c'est pour ça que rien n'a été vu.
test('capture : un seul magasin, à la racine du projet, quel que soit le répertoire de la session', () => {
  const dir = tempDir('tizi-racine');
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, 'brd', 'demo'), { recursive: true });
  writeFileSync(join(dir, 'brd/demo/state.yaml'), 'document: brd\nphase: discover\ninitiative: { name: "Démo", slug: demo }\n');
  // Un dépôt DÉJÀ abîmé par le défaut : un `.tizi/` parasite dans le dossier d'initiative.
  mkdirSync(join(dir, 'brd/demo/.tizi/sessions'), { recursive: true });
  const tr = join(dir, 't.jsonl');
  writeFileSync(tr, [
    JSON.stringify({ type: 'user', timestamp: '2026-11-02T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Mets à jour brd/demo/state.yaml, pousse sur brd/une-branche-git/ et vois brd/jamais-creee/state.yaml' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-11-02T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Noté.' }] } }),
  ].join('\n') + '\n');
  const capture = cwd => node(script('brd-builder', 'session-capture.mjs'), [],
    { cwd: dir, input: JSON.stringify({ cwd, session_id: 'abcd1234', transcript_path: tr, hook_event_name: 'Stop' }) });
  assert.equal(capture(dir).code, 0);
  assert.equal(capture(join(dir, 'brd', 'demo')).code, 0, 'la capture depuis un sous-répertoire échoue');

  // Un seul index, à la racine : la seconde capture a mis à jour la première, elle n'en a pas créé une autre.
  const index = readdirSync(join(dir, '.tizi/sessions')).filter(f => f.endsWith('.index.yaml'));
  assert.deepEqual(index, ['2026-11-02-abcd1234.index.yaml']);
  assert.deepEqual(readdirSync(join(dir, 'brd/demo/.tizi/sessions')), [], 'un second magasin est né dans le dossier d\'initiative');

  const e = yaml.load(readFileSync(join(dir, '.tizi/sessions', index[0]), 'utf8'));
  // Une initiative touchée est une initiative qui a un état sur le disque : un nom de branche Git et un
  // slug seulement évoqué portent le même motif `<document>/<slug>/`, et l'index en annonçait quatre
  // pour un seul dossier réel — au redémarrage suivant, trois condensés étaient réclamés pour rien.
  assert.deepEqual(e.initiatives, ['brd/demo']);
  // Le champ `condensed` ne s'écrit plus : `condenseOf` trouve le fichier par la convention de nom.
  assert.equal('condensed' in e, false, 'le champ `condensed` est encore écrit');
  // Les chemins de l'index sont relatifs à la racine, et résolus contre elle.
  assert.equal(e.transcript, '.tizi/sessions/2026-11-02-abcd1234.jsonl');
  assert.ok(existsSync(join(dir, e.transcript)) && existsSync(join(dir, e.extract)));
});

// ── Le garde-fou ne change pas d'avis quand on change de dossier (C1) ───────────────────────────────
// Tout s'ancrait sur le `cwd` du hook : depuis un sous-répertoire, `impl/config.yaml` n'y était pas et
// le garde-fou sortait en code 0 — « dépôt sans impl-builder ». Il se désarmait tout seul, en silence,
// au premier `cd`. Mesuré le 29 novembre 2026 sur `exemple/repo` sans rien y changer : `src/api/x.js`,
// hors du périmètre de la tâche en cours, refusé depuis la racine du dépôt et AUTORISÉ depuis `src/`.
// Un garde-fou qu'un déplacement désarme ne protège rien, et c'est le `cd` qui décidait.
test('garde-fou TDD : le même fichier, le même verdict depuis n\'importe quel répertoire', () => {
  const repo = join(sandbox(), 'repo');
  const depuis = (cwd, chemin) => node(script('impl-builder', 'tdd-guard.mjs'), [], { cwd, input: JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: chemin } }) });
  // Hors du périmètre de TK-002 (src/completude/**) : refus, d'où qu'on écrive — y compris en passant
  // par `..`, et y compris depuis un dossier qui n'existe pas encore au moment de l'écriture.
  for (const [label, cwd, chemin] of [
    ['la racine du dépôt', repo, 'src/api/x.js'],
    ['src/', join(repo, 'src'), 'api/x.js'],
    ['src/completude/, par ..', join(repo, 'src/completude'), '../api/x.js'],
    ['impl/demo/, par ../..', join(repo, 'impl/demo'), '../../src/api/x.js'],
    ['src/, en chemin absolu', join(repo, 'src'), join(repo, 'src/api/x.js')],
  ]) assert.equal(depuis(cwd, chemin).code, 2, `depuis ${label}, l'écriture hors périmètre passe : le garde-fou s'est désarmé`);
  // Et ce qui est autorisé le reste : la correction ne consiste pas à tout refuser.
  for (const [label, cwd, chemin] of [
    ['la racine du dépôt', repo, 'test/unit/b.test.js'],
    ['src/', join(repo, 'src'), '../test/unit/b.test.js'],
  ]) assert.equal(depuis(cwd, chemin).code, 0, `depuis ${label}, un test est refusé`);
  // Un fichier hors de l'ancre n'est pas l'affaire de ce projet, et un répertoire sans `impl/config.yaml`
  // au-dessus de lui n'a pas d'impl-builder : dans les deux cas le garde-fou ne gêne rien.
  const ailleurs = tempDir('tizi-ailleurs');
  assert.equal(depuis(repo, join(ailleurs, 'x.js')).code, 0, 'un fichier hors du projet est gardé par une configuration qui ne le connaît pas');
  assert.equal(depuis(ailleurs, 'x.js').code, 0, 'un dépôt sans impl-builder est gêné');
});

// ── Une lecture impossible rend un verdict, jamais un code de sortie emprunté (C2) ──────────────────
// Claude Code traite tout code autre que 0 et 2 comme une erreur NON bloquante et laisse passer
// l'écriture ; Copilot refuse l'appel sur toute sortie non nulle (`lib/agent-io.mjs`). Un fichier mal
// formé sortait donc en code 1 : garde-fou grand ouvert d'un côté, travail gelé de l'autre, contre la
// promesse de verdicts identiques. L'audit du 8 novembre en comptait trois ; il y en avait quatre — le
// journal des exécutions ne se lit qu'avec un chemin dans le périmètre, donc après les refus qui
// précèdent, et c'est ce qui l'avait caché.
test('garde-fou TDD : un fichier illisible se refuse, et ne sort jamais en code 1', () => {
  const repo = join(sandbox(), 'repo');
  const cas = [
    ['impl/config.yaml', 'paths: [\n  a: : :\n', 'src/api/x.js', /configuration de l'implémentation/],
    ['.impl/current.json', '{ "task": ', 'src/api/x.js', /tâche en cours/],
    ['impl/demo/state.yaml', 'tasks: [\n  - id: : :\n', 'src/api/x.js', /état d'implémentation/],
    ['.impl/runs.jsonl', '{"task":"TK-002","suite":"unit"\n', 'src/completude/x.js', /journal des exécutions/],
  ];
  for (const [fichier, abime, chemin, attendu] of cas) {
    const p = join(repo, fichier);
    const avant = readFileSync(p, 'utf8');
    writeFileSync(p, fichier.endsWith('.jsonl') ? avant + abime : abime);
    const r = guard(repo, { tool_name: 'Write', tool_input: { file_path: chemin } });
    assert.equal(r.code, 2, `${fichier} illisible sort en code ${r.code} : ce code ne veut pas dire la même chose chez les deux hôtes`);
    assert.match(r.err, attendu, `${fichier} illisible : le refus ne dit pas quel fichier réparer`);
    const o = JSON.parse(r.out);
    assert.equal(o.permissionDecision, 'deny');
    assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
    writeFileSync(p, avant);
  }
  // Rétabli, le garde-fou reprend son travail normal : le refus portait sur la lecture, pas sur le fichier.
  assert.equal(guard(repo, { tool_name: 'Write', tool_input: { file_path: 'test/unit/b.test.js' } }).code, 0);
});
