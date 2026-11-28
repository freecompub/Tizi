// Points d'entrée : commandes Claude Code et agents Copilot générés depuis entrypoints/entrypoints.yaml.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, node, sandbox, script, tempDir, AU_JOUR_FIGE } from './helpers.mjs';
import yaml from '../skills/brd-builder/scripts/lib/vendor/js-yaml.mjs';

const front = f => yaml.load(readFileSync(f, 'utf8').split(/^---$/m)[1]);
const source = yaml.load(readFileSync(join(ROOT, 'entrypoints/entrypoints.yaml'), 'utf8')).entrypoints;

// Un skill à qui une étape ordonne d'écrire un état doit avoir le droit d'écrire. `audit-builder`
// déclarait `allowed-tools: Read Bash(node:*)` — aucun outil d'écriture — alors que l'étape 3 de
// `tizi-audit` lui ordonne « Pose-le dans `audit/<slug>/state.yaml` », qu'aucun script ne crée ce
// fichier et que les deux étapes suivantes le lisent. Le chemin de travail s'arrêtait là, et aucun test
// ne le voyait : ceux du skill fabriquent l'état par programme, ce qui prouve que `audit.mjs` lit un
// état, pas qu'un agent sait en produire un. Bloquant B2 de l'audit indépendant du 8 novembre 2026.
//
// `allowed-tools` absent vaut « tous les outils » : seuls les skills qui restreignent sont concernés.
test('allowed-tools : qui a un état à remplir a le droit d\'écrire', () => {
  for (const s of readdirSync(join(ROOT, 'skills'))) {
    const fm = readFileSync(join(ROOT, 'skills', s, 'SKILL.md'), 'utf8').split(/^---$/m)[1];
    const outils = /^allowed-tools:(.*)$/m.exec(fm)?.[1];
    if (!outils) continue;
    const aRemplir = existsSync(join(ROOT, 'skills', s, 'templates', 'state.yaml'));
    const ordonne = source.filter(e => e.skill === s).some(e => /(Pose|Écris|Crée|pose|écris|crée)[^\n]*state\.yaml/.test(e.body ?? ''));
    if (!aRemplir && !ordonne) continue;
    assert.match(outils, /\bWrite\b/,
      `${s} restreint ses outils à «${outils.trim()}» mais ${aRemplir ? 'porte un gabarit d\'état' : 'reçoit l\'ordre d\'écrire un état'} : le chemin de travail s'arrête là`);
  }
});

test('source des points d\'entrée : skills existants, passages vers des entrées connues', () => {
  const names = new Set(source.map(e => e.name));
  for (const e of source) {
    if (e.skill) assert.ok(existsSync(join(ROOT, 'skills', e.skill, 'SKILL.md')), `${e.name} : skill ${e.skill} absent`);
    for (const h of e.handoffs ?? []) assert.ok(names.has(h), `${e.name} : passage vers ${h} inconnu`);
  }
  assert.ok(!source.find(e => e.name === 'tizi').tools.includes('edit'), 'le point d\'entrée tizi ne modifie rien');
  assert.ok(!source.find(e => e.name === 'tizi-backlog').tools.includes('edit'));
});

// Copilot « ignore tout nom d'outil inconnu » : un nom namespacé de VS Code comme
// execute/runInTerminal n'accorde donc RIEN à la CLI ni à l'agent cloud. Or chaque point d'entrée lance
// un script. Sans l'alias intégré `execute`, Tizi serait inerte sur ces deux surfaces.
// Alias intégrés, d'après la référence « Custom agents configuration » :
// execute (shell, Bash, powershell), read, edit, search, agent (custom-agent, Task), web, todo.
const ALIAS_COPILOT = new Set(['execute', 'read', 'edit', 'search', 'agent', 'web', 'todo',
  'shell', 'Bash', 'powershell', 'Read', 'NotebookRead', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit',
  'Grep', 'Glob', 'custom-agent', 'Task', 'WebSearch', 'WebFetch', 'TodoWrite']);
test('outils des agents Copilot : au moins un alias intégré par capacité nécessaire', () => {
  for (const e of source) {
    const tools = e.tools ?? [];
    assert.ok(tools.length, `${e.name} : aucun outil déclaré`);
    // Tout point d'entrée lance au moins un script : l'alias execute est indispensable.
    assert.ok(tools.includes('execute'), `${e.name} : sans l'alias « execute », la CLI et l'agent cloud ne peuvent lancer aucun script`);
    assert.ok(tools.some(t => ALIAS_COPILOT.has(t) && ['read', 'Read'].includes(t)), `${e.name} : aucun alias de lecture reconnu`);
    // Un nom namespacé est toléré (ignoré par la CLI), mais jamais SEUL pour une capacité.
    for (const t of tools.filter(x => x.includes('/'))) {
      const famille = t.split('/')[0];
      if (famille === 'execute') assert.ok(tools.includes('execute'), `${e.name} : ${t} sans l'alias execute`);
    }
  }
  // Et ce qui ne doit pas pouvoir écrire ne le peut toujours pas.
  for (const n of ['tizi', 'tizi-backlog', 'tizi-bug']) {
    const e = source.find(x => x.name === n);
    assert.ok(!(e.tools ?? []).includes('edit'), `${n} ne doit pas pouvoir éditer`);
  }
});

// Un choix fermé posé en texte libre se répond de travers : la personne devine les options, et la
// réponse est enregistrée comme une décision. Les trois étapes qui en posent demandent donc l'outil
// de questions, et l'ont dans leurs outils. tizi-backlog en est exclu : il n'applique qu'un plan déjà
// approuvé, et son niveau d'autonomie arrive en argument.
const A_CHOIX_FERMES = ['tizi', 'tizi-bug', 'tizi-sprint-review'];
test('choix fermés : l\'outil de questions est demandé, et accordé', () => {
  for (const n of A_CHOIX_FERMES) {
    const e = source.find(x => x.name === n);
    assert.ok((e.tools ?? []).includes('vscode/askQuestions'), `${n} : l'outil de questions n'est pas dans ses outils`);
    assert.match(e.body ?? '', /outil de questions de l'hôte/, `${n} : son corps ne demande pas l'outil de questions`);
    // La consigne doit survivre à la génération, des deux côtés.
    for (const f of [join(ROOT, 'commands', `${n}.md`), join(ROOT, 'com.github.copilot/agents', `${n}.agent.md`)]) {
      assert.match(readFileSync(f, 'utf8'), /outil de questions de l'hôte/, `${f} : consigne perdue à la génération`);
    }
    assert.match(readFileSync(join(ROOT, 'com.github.copilot/agents', `${n}.agent.md`), 'utf8'), /vscode\/askQuestions/, `${n} : outil absent de l'agent Copilot généré`);
  }
  // Toute étape qui dialogue a l'outil ; seul l'exécuteur du backlog s'en passe, et c'est voulu.
  for (const e of source) {
    if (e.name === 'tizi-backlog') { assert.ok(!(e.tools ?? []).includes('vscode/askQuestions'), 'tizi-backlog n\'a pas à poser de question'); continue; }
    assert.ok((e.tools ?? []).includes('vscode/askQuestions'), `${e.name} : aucun outil de questions`);
  }
});

for (const target of ['claude', 'copilot', 'both']) test(`génération des points d'entrée : cible ${target}`, () => {
  const proj = tempDir(`tizi-ep-${target}`);
  assert.equal(node(join(ROOT, 'install.mjs'), ['--project', proj, '--target', target]).code, 0);
  const skillsDir = target === 'copilot' ? '.github/skills' : '.claude/skills';
  if (target !== 'copilot') {
    const cmds = readdirSync(join(proj, '.claude/commands'));
    assert.equal(cmds.length, source.length);
    for (const c of cmds) {
      const text = readFileSync(join(proj, '.claude/commands', c), 'utf8');
      assert.ok(front(join(proj, '.claude/commands', c)).description);
      for (const m of text.matchAll(/`([^`]*\/SKILL\.md)`/g)) assert.ok(existsSync(join(proj, m[1])), `${c} : chemin ${m[1]} introuvable`);
    }
    // Les sous-agents internes portent la même marque que côté Copilot : ce ne sont pas des points d'entrée.
    const adir = join(proj, '.claude/agents');
    if (existsSync(adir)) for (const f of readdirSync(adir)) {
      const a = front(join(adir, f));
      assert.equal(a['user-invocable'], false, `${f} : sous-agent interne non marqué non invocable`);
      assert.match(a.description ?? '', /ne pas utiliser directement/, `${f} : la description doit le dire aussi, Claude Code l'affichant encore`);
    }
  }
  if (target !== 'claude') {
    const dir = join(proj, '.github/agents');
    const agents = new Map(readdirSync(dir).map(f => [f, front(join(dir, f))]));
    const names = new Set([...agents.values()].map(a => a.name));
    for (const [f, a] of agents) {
      assert.equal(a.name, f.replace(/\.agent\.md$/, ''));
      for (const h of a.handoffs ?? []) assert.ok(names.has(h.agent), `${f} : passage vers ${h.agent} absent`);
      const isEntry = source.some(e => e.name === a.name);
      assert.equal(a['user-invocable'] === false, !isEntry, `${f} : seuls les points d'entrée sont proposés à l'utilisateur`);
      for (const m of readFileSync(join(dir, f), 'utf8').matchAll(/`([^`]*\/SKILL\.md)`/g)) assert.ok(m[1].startsWith(skillsDir) && existsSync(join(proj, m[1])), `${f} : chemin ${m[1]}`);
    }
  }
});

test('étape suivante calculée sur l\'exemple', () => {
  const dir = sandbox();
  const r = node(script('brd-builder', 'next-step.mjs'), ['.', '--json', ...AU_JOUR_FIGE], { cwd: dir });
  assert.equal(r.code, 0, r.err);
  const by = Object.fromEntries(JSON.parse(r.out).map(x => [x.slug, x]));
  assert.equal(by.demo.next.entry, 'tizi-impl');
  assert.equal(by.green.next.entry, 'tizi-sad', 'une conception seule repart de la conception, pas du BRD');
  const repo = node(script('brd-builder', 'next-step.mjs'), ['.', '--json', ...AU_JOUR_FIGE], { cwd: join(dir, 'repo') });
  assert.equal(JSON.parse(repo.out).find(x => x.slug === 'demo').next.entry, 'tizi-test');
});

// Installation partielle. Le point d'entrée « tizi » n'a pas de skill : install.mjs fait tomber son
// {scripts} sur brd-builder, sinon sur le premier skill installé. Cela marche parce que les scripts
// communs qu'il appelle sont dans TOUS les skills — règle vraie, jamais écrite, jamais vérifiée. Un
// script commun ajouté à sept skills sur huit casserait --skills <le huitième> en silence.
//
// Et c'est arrivé : la liste était écrite à la main et le huitième skill, audit-builder, livré le
// 7 novembre 2026, n'y a jamais été ajouté. Il manquait `adopt.mjs`, que le corps de « tizi » appelle,
// et `--skills audit-builder` posait donc un /tizi cassé — trouvé par l'audit indépendant du
// 8 novembre, pas par ce test. La boucle se lit maintenant depuis `skills/` : un neuvième skill est
// couvert sans que personne y pense.
for (const seul of readdirSync(join(ROOT, 'skills')))
  test(`installation partielle : --skills ${seul} produit des points d'entrée utilisables`, () => {
    const proj = tempDir(`tizi-part-${seul}`);
    const r = node(join(ROOT, 'install.mjs'), ['--project', proj, '--target', 'claude', '--skills', seul]);
    assert.equal(r.code, 0, r.err);

    // Seul le skill demandé est posé.
    assert.deepEqual(readdirSync(join(proj, '.claude/skills')), [seul]);

    // Les points d'entrée posés sont ceux de ce skill, plus « tizi » qui n'en a pas.
    const cmds = readdirSync(join(proj, '.claude/commands')).map(f => f.replace(/\.md$/, ''));
    assert.ok(cmds.includes('tizi'), 'le point d\'étape est toujours posé');
    for (const e of source) {
      if (e.skill && e.skill !== seul) assert.ok(!cmds.includes(e.name), `${e.name} ne devrait pas être posé sans ${e.skill}`);
    }

    // Et surtout : tout script cité par une commande posée doit exister.
    for (const c of cmds) {
      const text = readFileSync(join(proj, '.claude/commands', `${c}.md`), 'utf8');
      for (const m of text.matchAll(/`?(\.claude\/skills\/[a-z-]+\/scripts\/[a-z0-9-]+\.mjs)`?/g)) {
        assert.ok(existsSync(join(proj, m[1])), `/${c} appelle ${m[1]}, absent avec --skills ${seul}`);
      }
      for (const m of text.matchAll(/`([^`]*\/SKILL\.md)`/g)) assert.ok(existsSync(join(proj, m[1])), `/${c} : ${m[1]} introuvable`);
    }
  });
