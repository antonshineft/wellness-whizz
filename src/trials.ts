/**
 * Trial reels: the same footage with one line changed, published as Instagram trial reels (shown to non-followers
 * only, never on the profile grid) so openings and endings can be compared on real viewers.
 *
 *  1. writeTrials: the Claude API writes alternative lines for a rendered video. Each trial changes exactly one line
 *     (scene 1, the hook, or the last scene, the ending), so a difference in the numbers has one cause.
 *  2. The "Trial video" workflow (video/trials.py) re-narrates and recompiles each trial from the kept clips (no new
 *     footage is paid for) and reports the file here.
 *  3. postTrial schedules a file as a trial reel through Zernio, only when the owner said yes. Trials are never deleted.
 *  4. trialStats reads each trial's numbers back from Zernio (skip rate, watch time, shares, saves).
 *  5. The daily loop (nextTrialBatch, autoPostTrials; TRIALS_AUTO=true): every morning the workflow asks for
 *     yesterday's video, renders three variations and schedules them for the same day, on the owner's standing yes.
 *
 * The hook formats and the four ways an opening fails follow the open "hook-master" skill by Liam Johnston.
 */
import { claudeJson } from './claude';
import { MAX_SCENE_WORDS, getVideo, parseScript, type VideoEnv, type VideoScript } from './videos';
import { createPost, deletePost, getPost, listAccounts, postAnalytics, recentPublished, uploadVideo, type ZernioEnv, uploadMedia } from './zernio';

/** hook, ending: one spoken line changed (the first kind of trial). shot, voice, short: the three tests of a daily batch since 19 Nov 2026.
 *  style: the whole reel remade in another look (every clip is generated again), added by hand for a round.
 *  control: the reel exactly as it went out, posted beside one change so the two meet the same viewers at the same hour. */
export type TrialKind = 'hook' | 'ending' | 'shot' | 'voice' | 'short' | 'style' | 'control';

export interface TrialRow {
  id: number;
  slug: string;
  n: number;
  kind: TrialKind;
  format: string;
  line: string;
  why: string;
  /** written (waiting for the render) | ready (file rendered, waiting for the owner's yes) | posted (scheduled or live as a trial reel) */
  status: string;
  video_url: string;
  publish_id: string;
  scheduled_for: string;
  /** The follow ending this trial is rendered with (FOLLOW_ENDINGS), or '' for none. */
  ending: string;
  /** What a test needs beyond its line, as JSON: the new opening picture, the scenes of a short cut. */
  data: string;
  created_at: string;
  updated_at: string;
}

/**
 * The follow endings (video/follow_ending.py): a few seconds after the story in which the narrator asks for a follow
 * and the picture shows the tap. "pointer" points at Instagram's own Follow button, so it only suits Instagram.
 * "send" asks for a send instead (SEND_LINE), spoken in the trial's own voice.
 */
export const FOLLOW_ENDINGS = ['card', 'drawn', 'pointer', 'send'] as const;

const MIN_LINE_WORDS = 16;

const TRIAL_SYSTEM = `You write alternative lines for a finished 90-second narrated explainer video about a supplement, so the owner can test which opening or ending keeps strangers watching.

The pictures are already made and cannot change. Every line you write is spoken over the existing picture of its scene, so it must fit that picture: the first thing named in an opening should be what the viewer is looking at.

An OPENING (scene 1) has two jobs: make the topic clear at once, and make the right viewer curious about something this video really answers. It fails in one of four ways: delay (the subject arrives late), confusion (it needs a second listen, or a pronoun has nothing behind it), irrelevance (it is not about the viewer's own life, body or belief), disinterest (clear but obvious, no gap between what the viewer believes and what the video shows). Find the contrast first: what the viewer believes now against what this video shows. Then write it in the requested format:
- fortune teller: what the viewer will notice or know the next time something ordinary happens to them
- experimenter: somebody in the story tried something, and the result is about to be shown
- investigator: why a familiar thing happens, posed as an open case
- contrarian: a common belief stated plainly and refused
- teacher: a plain promise of what the next ninety seconds explain
- cold fact: the single strangest true fact of the story, said flat, with no set-up
The opening must lead straight into scene 2 as it is already written.

An ENDING (the last scene) follows the second-to-last scene as written and lands the payoff. Requested formats:
- question: leaves the viewer one honest question about their own habit
- mirror: turns the story onto the viewer's own day in one concrete picture
- full circle: lands the opening image with its new meaning, without announcing the return
- quiet fact: ends on the smallest true detail that changes how the whole story reads
- share line: a closing thought someone would send to one particular person in their life (never ask for the share)

Rules that never bend:
- Only facts that are already in the script, at their true size. No new numbers, studies, names, dates or quotes.
- No doses, no health promises, no advice, no warnings. The video tells a story.
- No call to follow, like, comment, share or visit anything. No website, no brand, no "link in bio".
- Each line is ${MIN_LINE_WORDS} to ${MAX_SCENE_WORDS} spoken words: it must fill about nine seconds and not run over.
- Plain spoken English, short sentences, digits written the way a narrator says them. No dashes, no emoji, no stage directions.
- Never use: "is not just", "You think", "Watch the", "Look at", "Here is", "Back to", "Remember", "Most people think", "Nobody tells you", "turns out", "the truth is", "plot twist", "little did", "What if I told you".
- Each line must differ from the original line and from the other lines in its grammatical move and its first two words.`;

const trialsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    trials: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['hook', 'ending'] },
          format: { type: 'string', description: 'The requested format, in its listed name.' },
          line: { type: 'string', description: `The spoken line that replaces the original, ${MIN_LINE_WORDS} to ${MAX_SCENE_WORDS} words.` },
          why: { type: 'string', description: 'One short sentence for the owner: the contrast this line uses.' },
        },
        required: ['kind', 'format', 'line', 'why'],
      },
    },
  },
  required: ['trials'],
};

function wordsIn(text: string): number {
  return text.replace(/\[[^\]]*\]/g, ' ').trim().split(/\s+/).filter(Boolean).length;
}

const HOOK_FORMATS = ['investigator', 'cold fact', 'contrarian', 'fortune teller', 'experimenter', 'teacher'];
const ENDING_FORMATS = ['mirror', 'question', 'quiet fact', 'full circle', 'share line'];

/** The plan for a batch: which line each trial changes and in which format, rotating so later batches try new formats. */
export function trialPlan(hooks: number, endings: number, already: TrialRow[]): { kind: TrialKind; format: string }[] {
  const used = (kind: TrialKind) => new Set(already.filter((r) => r.kind === kind).map((r) => r.format));
  const pick = (kind: TrialKind, pool: string[], count: number) => {
    const fresh = pool.filter((f) => !used(kind).has(f));
    const order = [...fresh, ...pool.filter((f) => !fresh.includes(f))];
    return Array.from({ length: count }, (_, i) => ({ kind, format: order[i % order.length] }));
  };
  return [...pick('hook', HOOK_FORMATS, hooks), ...pick('ending', ENDING_FORMATS, endings)];
}

export async function listTrials(db: D1Database, slug?: string): Promise<TrialRow[]> {
  const q = slug
    ? db.prepare('SELECT * FROM video_trials WHERE slug = ? ORDER BY n').bind(slug)
    : db.prepare('SELECT * FROM video_trials ORDER BY id DESC LIMIT 200');
  return (await q.all<TrialRow>()).results ?? [];
}

export async function getTrial(db: D1Database, slug: string, n: number): Promise<TrialRow | null> {
  return db.prepare('SELECT * FROM video_trials WHERE slug = ? AND n = ?').bind(slug, n).first<TrialRow>();
}

/** Ask the Claude API for a batch of one-line trials of a rendered video and store them as "written". */
export async function writeTrials(env: VideoEnv, slug: string, hooks = 2, endings = 1): Promise<{ ok: true; trials: TrialRow[] } | { ok: false; message: string }> {
  const video = await getVideo(env.DB, slug);
  const script = video ? parseScript(video.script_json) : null;
  if (!video || !script) return { ok: false, message: `no video script for "${slug}"` };
  if (!video.video_url) return { ok: false, message: `"${slug}" has not been rendered yet; trials reuse its footage` };
  const already = await listTrials(env.DB, slug);
  const plan = trialPlan(Math.min(4, Math.max(0, hooks)), Math.min(4, Math.max(0, endings)), already);
  if (!plan.length) return { ok: false, message: 'nothing asked for' };
  const last = script.scenes.length;
  const user = [
    `Video: ${script.title}`,
    '',
    'The script as rendered (narration | picture):',
    ...script.scenes.map((s, i) => `${i + 1}. ${s.narration} | ${s.visual}`),
    '',
    already.length ? `Lines already tried, do not repeat their move:\n${already.map((r) => `- (${r.kind}) ${r.line}`).join('\n')}\n` : '',
    `Write exactly ${plan.length} trials, in this order:`,
    ...plan.map((p, i) => `${i + 1}. ${p.kind === 'hook' ? `a new OPENING for scene 1, format: ${p.format}` : `a new ENDING for scene ${last}, format: ${p.format}`}`),
  ].join('\n');
  const out = await claudeJson<{ trials: { kind: TrialKind; format: string; line: string; why: string }[] }>(env, TRIAL_SYSTEM, user, trialsSchema, { tier: 'fast', maxTokens: 3000 });
  const lines = (out.trials ?? []).slice(0, plan.length).map((t, i) => ({ kind: plan[i].kind, format: plan[i].format, line: String(t.line ?? '').replace(/\s+/g, ' ').replace(/[–—]/g, ',').trim(), why: String(t.why ?? '').trim().slice(0, 300) }));
  const bad = lines.find((t) => wordsIn(t.line) > MAX_SCENE_WORDS || wordsIn(t.line) < 8);
  if (lines.length !== plan.length || bad) return { ok: false, message: bad ? `a line has ${wordsIn(bad.line)} words (limit ${MAX_SCENE_WORDS}); ask again` : 'the model returned too few lines; ask again' };
  let n = already.reduce((m, r) => Math.max(m, r.n), 0);
  for (const t of lines) {
    n += 1;
    await env.DB.prepare("INSERT INTO video_trials (slug, n, kind, format, line, why, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'written', datetime('now'), datetime('now'))")
      .bind(slug, n, t.kind, t.format, t.line, t.why).run();
  }
  return { ok: true, trials: (await listTrials(env.DB, slug)).slice(-lines.length) };
}

/** What the send ending says, the same on every video (the owner's wording, 18 Nov 2026). */
export const SEND_LINE = 'Send this to someone with a curious mind.';

interface TrialData {
  /** shot: what the new opening scene shows. */
  visual?: string;
  /** style: the look the whole reel is remade in ("felt": needle-felted wool stop-motion). */
  style?: string;
  /** short: the scenes kept (1-based numbers of the original) with their tightened narration. */
  scenes?: { scene: number; narration: string }[];
}

function trialData(row: TrialRow): TrialData {
  try {
    return row.data ? (JSON.parse(row.data) as TrialData) : {};
  } catch {
    return {};
  }
}

type TrialJob = { slug: string; title: string; script: VideoScript; caption: string; ending: string; voice?: string; new_opening?: boolean; send_line?: string; style?: string };

/**
 * The render job for one trial; the file is named <slug>-t<n>.
 *  hook, ending: the original script with the one line swapped.
 *  shot: scene 1 gets a new picture (drawn again by the renderer) and a line written for it.
 *  voice: the script as it is, spoken by the Google voice.
 *  short: some scenes kept, each playing over its own kept clip, with tightened narration.
 */
export function trialJob(script: VideoScript, caption: string, row: TrialRow): TrialJob {
  const data = trialData(row);
  const base = { slug: `${row.slug}-t${row.n}`, title: script.title, caption, ending: row.ending ?? '', send_line: SEND_LINE };
  if (row.kind === 'shot') {
    const scenes = script.scenes.map((s, i) => (i === 0 ? { ...s, narration: row.line, visual: data.visual || s.visual } : s));
    return { ...base, script: { ...script, scenes }, new_opening: true };
  }
  if (row.kind === 'voice') {
    // with scenes: the Google voice on a short cut; without: on the whole script
    const cut = (data.scenes ?? []).filter((k) => script.scenes[k.scene - 1]).map((k) => ({ ...script.scenes[k.scene - 1], narration: k.narration, clip: k.scene }));
    return { ...base, script: cut.length ? { ...script, scenes: cut } : script, voice: 'google' };
  }
  if (row.kind === 'control') return { ...base, script };
  if (row.kind === 'style') return { ...base, script, style: data.style || 'felt' };
  if (row.kind === 'short') {
    const scenes = (data.scenes ?? []).filter((k) => script.scenes[k.scene - 1]).map((k) => ({ ...script.scenes[k.scene - 1], narration: k.narration, clip: k.scene }));
    return { ...base, script: { ...script, scenes: scenes.length ? scenes : script.scenes } };
  }
  const at = row.kind === 'hook' ? 0 : script.scenes.length - 1;
  const scenes = script.scenes.map((s, i) => (i === at ? { ...s, narration: row.line } : s));
  return { ...base, script: { ...script, scenes } };
}

/** What the renderer itself accepts in one scene (video/render.py MAX_SCENE_WORDS); the writers are asked for less. */
const RENDER_MAX_WORDS = 34;

const TESTS_SYSTEM = `You prepare tests of a finished 90-second narrated explainer video (hand-drawn animation: a soft-teal cartoon figure, pastel objects, cream paper background), so the owner can learn on real viewers what keeps strangers watching. The script and its pictures are given. You write two things.

1. A NEW OPENING SHOT (scene 1 is drawn again; every other scene keeps its picture).
Most viewers leave within three seconds, so the new picture must be the strangest image this story has, already moving in its first second: never a wide calm establishing shot, never a figure standing still, never a slow push-in before anything happens. Write "visual" the way the scenes below are written ("0 to 4 s: ... 4 to 7 s: ... 7 to 10 s: ..."), naming exact objects, colours and motion. Keep the same figure and the same hand-drawn world, but give this opening its own composition (a different framing and camera move from the original scene 1) and one strong accent colour that belongs to the subject (the red of a chilli, the purple of acai), with the cream paper still behind it. No text, numbers or lettering in the picture. Then write "line": what the narrator says over that picture. It opens on one real person in one exact moment (the owner, 29 Nov 2026): a person the script already names, with the place, year or detail the script gives, so the viewer meets somebody before any idea ("In 1961 a thirty-three-year-old lab worker watched his cell cultures die on schedule"). When the script names nobody, open on the most specific real situation it describes. Never invent a person, a quote, a feeling or a detail, never speak as "I" or "we", and never open with a general statement about people, science or health. The new picture shows that same moment, so the first thing named is what the viewer is looking at, the surprise arrives in the first sentence, and the line leads straight into scene 2 as written.

2. A SHORT CUT of 45 to 60 seconds: choose 5 or 6 of the scenes, always scene 1 and the last scene, in their original order, so the story still makes sense to someone who never saw the long version. Each kept scene plays over its own existing picture, so its narration must still fit that picture. Tighten each kept line where it helps and carry over, in a few words, any fact from a dropped scene that the story cannot do without. Count the words of every kept line: none may be longer than ${MAX_SCENE_WORDS - 2} words, so when a fact is carried over, something else in that line has to go.

Rules that never bend:
- Only facts that are already in the script, at their true size. No new numbers, studies, names, dates or quotes.
- No doses, no health promises, no advice, no warnings.
- No call to follow, like, comment or visit anything, no website, no brand.
- Every narration line is ${MIN_LINE_WORDS} to ${MAX_SCENE_WORDS} spoken words. Plain spoken English, short sentences, digits written the way a narrator says them. No dashes, no emoji, no stage directions.
- Never use: "is not just", "You think", "Watch the", "Look at", "Here is", "Back to", "Remember", "Most people think", "Nobody tells you", "turns out", "the truth is", "plot twist", "little did", "What if I told you".`;

const testsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    shot: {
      type: 'object',
      additionalProperties: false,
      properties: {
        visual: { type: 'string', description: 'The new scene 1 picture, second by second.' },
        line: { type: 'string', description: `What the narrator says over it, ${MIN_LINE_WORDS} to ${MAX_SCENE_WORDS} words.` },
        why: { type: 'string', description: 'One short sentence for the owner: why this image, against the original opening.' },
      },
      required: ['visual', 'line', 'why'],
    },
    short: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scenes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { scene: { type: 'integer', description: 'The number of the original scene kept.' }, narration: { type: 'string' } },
            required: ['scene', 'narration'],
          },
        },
        why: { type: 'string', description: 'One short sentence for the owner: what was dropped.' },
      },
      required: ['scenes', 'why'],
    },
  },
  required: ['shot', 'short'],
};

/**
 * The three tests of a rendered video (the owner, 18 Nov 2026): a new opening shot, the Google voice, a short cut.
 * One call to the Claude API writes the new opening and the cut; the voice test needs no writing.
 */
export async function writeTests(env: VideoEnv, slug: string, only: 'all' | 'shot' = 'all'): Promise<{ ok: true; trials: TrialRow[] } | { ok: false; message: string }> {
  const video = await getVideo(env.DB, slug);
  const script = video ? parseScript(video.script_json) : null;
  if (!video || !script) return { ok: false, message: `no video script for "${slug}"` };
  if (!video.video_url) return { ok: false, message: `"${slug}" has not been rendered yet; trials reuse its footage` };
  const already = await listTrials(env.DB, slug);
  const last = script.scenes.length;
  const user = [`Video: ${script.title}`, '', 'The script as rendered (narration | picture):', ...script.scenes.map((s, i) => `${i + 1}. ${s.narration} | ${s.visual}`)].join('\n');
  type Out = { shot: { visual: string; line: string; why: string }; short: { scenes: { scene: number; narration: string }[]; why: string } };
  const clean = (t: unknown) => String(t ?? '').replace(/\s+/g, ' ').replace(/[–—]/g, ',').trim();
  // The writer sometimes overruns a word limit. One bad answer must not cost the night's batch (it did on 30 Nov
  // 2026), so it is asked again, up to three times, and told what was wrong.
  let out = {} as Out;
  let line = '';
  let visual = '';
  let kept: { scene: number; narration: string }[] = [];
  let problem = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    out = await claudeJson<Out>(env, TESTS_SYSTEM, problem ? `${user}\n\nYour last answer could not be used: ${problem}. Write all of it again, inside every limit.` : user, testsSchema, { tier: 'fast', maxTokens: 6000 });
    line = clean(out.shot?.line);
    visual = clean(out.shot?.visual);
    kept = (out.short?.scenes ?? []).map((k) => ({ scene: Math.round(Number(k.scene)), narration: clean(k.narration) })).filter((k) => k.scene >= 1 && k.scene <= last).sort((x, y) => x.scene - y.scene);
    const numbers = kept.map((k) => k.scene);
    problem = '';
    if (wordsIn(line) > RENDER_MAX_WORDS || wordsIn(line) < 8) problem = `the new opening line has ${wordsIn(line)} words; it must have 8 to ${MAX_SCENE_WORDS}`;
    else if (visual.length < 80) problem = 'the new opening picture is described too briefly';
    else if (kept.length < 4 || kept.length > 7 || new Set(numbers).size !== numbers.length || numbers[0] !== 1 || numbers[numbers.length - 1] !== last || kept.some((k) => wordsIn(k.narration) > RENDER_MAX_WORDS || wordsIn(k.narration) < 6)) {
      problem = `the short cut is unusable (scenes ${numbers.join(',') || 'none'} of ${last}; words ${kept.map((k) => wordsIn(k.narration)).join(',')}; limit ${RENDER_MAX_WORDS})`;
    }
    if (!problem) break;
  }
  if (problem) return { ok: false, message: `${problem}; ask again` };
  type Row = { kind: TrialKind; format: string; line: string; why: string; data: TrialData };

  const shot: Row = { kind: 'shot', format: 'new opening shot on a real person', line, why: clean(out.shot.why).slice(0, 300), data: { visual } };
  // The owner, 23 Nov 2026: against the reel as it went out, for two weeks: the new opening shot, and a shorter cut in the Google voice.
  const rows: Row[] = only === 'shot'
    ? [
        { kind: 'control', format: 'original', line: script.scenes[0].narration, why: 'The reel as it went out, for comparison at the same hour.', data: {} },
        shot,
        // the owner kept a Google-voice version in the batch, and let it be the shorter one (23 Nov 2026)
        { kind: 'voice', format: `google voice, short cut of ${kept.length} scenes`, line: kept[0].narration, why: `The Google voice on a shorter cut. ${clean(out.short.why)}`.slice(0, 300), data: { scenes: kept } },
      ]
    : [
        shot,
        { kind: 'voice', format: 'google voice', line: 'The same script and pictures, spoken by the Google voice.', why: 'Tests the narrator: a warm Google voice against the house voice.', data: {} },
        { kind: 'short', format: `short cut, ${kept.length} scenes`, line: kept[0].narration, why: clean(out.short.why).slice(0, 300), data: { scenes: kept } },
      ];
  let n = already.reduce((m, r) => Math.max(m, r.n), 0);
  for (const t of rows) {
    n += 1;
    await env.DB.prepare("INSERT INTO video_trials (slug, n, kind, format, line, why, data, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'written', datetime('now'), datetime('now'))")
      .bind(slug, n, t.kind, t.format, t.line, t.why, JSON.stringify(t.data)).run();
  }
  return { ok: true, trials: (await listTrials(env.DB, slug)).slice(-rows.length) };
}

/**
 * Give every waiting trial of a video its follow ending. The three trials of a batch get the three endings, and the
 * order moves on by one with every batch, so over time each ending meets each trial slot equally often and neither
 * comparison (the lines, the endings) leans on the other.
 */
async function assignEndings(db: D1Database, slug: string): Promise<void> {
  const waiting = (await listTrials(db, slug)).filter((r) => r.status === 'written' && !r.ending);
  if (!waiting.length) return;
  const batches = (await db.prepare("SELECT COUNT(DISTINCT slug) AS c FROM video_trials WHERE ending != '' AND slug != ?").bind(slug).first<{ c: number }>())?.c ?? 0;
  for (const r of waiting) {
    // a control and the one change it is compared with share an ending, so the ending is not a second difference
    const paired = waiting.some((w) => w.kind === 'control');
    const ending = FOLLOW_ENDINGS[(batches + (paired ? 0 : r.n - 1)) % FOLLOW_ENDINGS.length];
    await db.prepare("UPDATE video_trials SET ending = ?, updated_at = datetime('now') WHERE id = ?").bind(ending, r.id).run();
  }
}

/** What the workflow renders next for a slug: every trial still "written", as ready-made render jobs. */
export async function trialJobs(env: VideoEnv, slug: string): Promise<{ n: number; job: ReturnType<typeof trialJob> }[]> {
  const video = await getVideo(env.DB, slug);
  const script = video ? parseScript(video.script_json) : null;
  if (!video || !script) return [];
  await assignEndings(env.DB, slug);
  return (await listTrials(env.DB, slug)).filter((r) => r.status === 'written').map((r) => ({ n: r.n, job: trialJob(script, video.caption, r) }));
}

/** Add one test that remakes the whole reel in another look (nine clips are generated: about the cost of a new reel). */
export async function addStyleTest(env: VideoEnv, slug: string, style: string, ending = ''): Promise<{ ok: true; trial: TrialRow } | { ok: false; message: string }> {
  if (style !== 'felt') return { ok: false, message: 'the only other look so far is "felt"' };
  const video = await getVideo(env.DB, slug);
  if (!video || !parseScript(video.script_json) || !video.video_url) return { ok: false, message: `no rendered video "${slug}"` };
  const already = await listTrials(env.DB, slug);
  const mine = already.find((r) => r.kind === 'style' && trialData(r).style === style);
  if (mine) {
    // already there and not yet rendered: only its ending can still be chosen
    if (mine.status === 'written' && (FOLLOW_ENDINGS as readonly string[]).includes(ending)) {
      await env.DB.prepare('UPDATE video_trials SET ending = ? WHERE id = ?').bind(ending, mine.id).run();
      return { ok: true, trial: (await getTrial(env.DB, slug, mine.n))! };
    }
    return { ok: false, message: 'this video already has that test' };
  }
  const n = already.reduce((m, r) => Math.max(m, r.n), 0) + 1;
  await env.DB.prepare("INSERT INTO video_trials (slug, n, kind, format, line, why, data, status, created_at, updated_at) VALUES (?, ?, 'style', ?, ?, ?, ?, 'written', datetime('now'), datetime('now'))")
    .bind(slug, n, `${style} stop-motion`, 'The same script and voice, every picture remade as felt stop-motion.', 'Tests the look: felt miniatures against the hand-drawn style.', JSON.stringify({ style })).run();
  // the owner may name the ending ("card": the follow button); otherwise the rotation gives it one
  if ((FOLLOW_ENDINGS as readonly string[]).includes(ending)) await env.DB.prepare('UPDATE video_trials SET ending = ? WHERE slug = ? AND n = ?').bind(ending, slug, n).run();
  return { ok: true, trial: (await getTrial(env.DB, slug, n))! };
}

/** Send a rendered trial that was never posted back to the renderer (its file is made again from the current rules). */
export async function redoTrial(db: D1Database, slug: string, n: number): Promise<boolean> {
  const r = await db.prepare("UPDATE video_trials SET status = 'written', video_url = '', updated_at = datetime('now') WHERE slug = ? AND n = ? AND status = 'ready'").bind(slug, n).run();
  return (r.meta.changes ?? 0) > 0;
}

export async function markTrialReady(db: D1Database, slug: string, n: number, videoUrl: string): Promise<boolean> {
  const r = await db.prepare("UPDATE video_trials SET status = 'ready', video_url = ?, updated_at = datetime('now') WHERE slug = ? AND n = ? AND status IN ('written', 'ready')").bind(videoUrl, slug, n).run();
  return (r.meta.changes ?? 0) > 0;
}

/**
 * Schedule one rendered trial on Instagram. mode "trial": a real trial reel (non-followers only, graduates only by
 * hand), which Instagram allows from 1,000 followers. mode "reels_tab": an ordinary reel kept out of the feed and the
 * main grid (it shows under the profile's Reels tab), the nearest thing below that follower count.
 */
export async function postTrial(env: VideoEnv, slug: string, n: number, when: string, mode: 'trial' | 'reels_tab' = 'trial'): Promise<{ ok: true; id: string; when: string } | { ok: false; message: string }> {
  const row = await getTrial(env.DB, slug, n);
  if (!row || !row.video_url) return { ok: false, message: 'no rendered trial with that number' };
  if (row.status === 'posted') return { ok: false, message: `already scheduled (${row.publish_id})` };
  const video = await getVideo(env.DB, slug);
  if (!video) return { ok: false, message: 'the original video row is gone' };
  const z = env as ZernioEnv;
  const accounts = await listAccounts(z);
  if (!accounts.ok) return { ok: false, message: accounts.message };
  const targets = accounts.accounts.filter((a) => a.platform === 'instagram').map((a) => ({ platform: a.platform, accountId: a.id }));
  if (!targets.length) return { ok: false, message: 'no Instagram account is connected in Zernio' };
  const res = await fetch(row.video_url, { redirect: 'follow' });
  if (!res.ok) return { ok: false, message: `fetching the rendered file failed: HTTP ${res.status}` };
  const up = await uploadVideo(z, await res.arrayBuffer(), `${slug}-t${n}-${Date.now()}.mp4`);
  if (!up.ok) return up;
  // Without a cover Instagram shows the video's first frame, which is sometimes blank. The original reel's render
  // leaves a clean frame beside its file (<name>-cover.jpg); use it, and post without one only if it cannot be read.
  let coverUrl = '';
  try {
    const cr = await fetch(video.video_url.replace(/\.mp4(\?.*)?$/, '-cover.jpg'), { redirect: 'follow' });
    // The release store serves it as a generic file, so the JPEG is recognised by its first two bytes.
    const body = cr.ok ? await cr.arrayBuffer() : null;
    const head = body ? new Uint8Array(body, 0, 2) : null;
    const bytes = body && head && head[0] === 0xff && head[1] === 0xd8 ? body : null;
    const cu = bytes && bytes.byteLength > 2000 ? await uploadMedia(z, bytes, `${slug}-t${n}-${Date.now()}-cover.jpg`, 'image/jpeg') : null;
    if (cu?.ok) coverUrl = cu.url;
    else console.warn(`trial cover not attached for ${slug} #${n}: ${cu ? cu.message : `HTTP ${cr.status}`}`);
  } catch (err) {
    console.warn(`trial cover not attached for ${slug} #${n}: ${String(err)}`);
  }
  const post = await createPost(z, { ...(coverUrl ? { coverUrl } : {}), content: video.caption, mediaUrl: up.url, targets, madeWithAi: true, title: parseScript(video.script_json)?.title, scheduledFor: when, timezone: 'Europe/Madrid', ...(mode === 'trial' ? { trial: 'MANUAL' as const } : { shareToFeed: false }) });
  if (!post.ok) return post;
  await env.DB.prepare("UPDATE video_trials SET status = 'posted', publish_id = ?, scheduled_for = ?, updated_at = datetime('now') WHERE id = ?").bind(post.id, when, row.id).run();
  return { ok: true, id: post.id, when };
}

export interface TrialStat {
  slug: string;
  n: number;
  kind: string;
  format: string;
  line: string;
  /** The follow ending the trial carries, or '' for none. */
  ending: string;
  scheduled_for: string;
  views: number | null;
  reach: number | null;
  skip_rate: number | null;
  avg_watch_seconds: number | null;
  likes: number | null;
  shares: number | null;
  saves: number | null;
  comments: number | null;
  follows: number | null;
  note?: string;
}

/** Every posted trial with its numbers from Zernio's analytics (empty until Instagram has reported them). */
export async function trialStats(env: VideoEnv, slug?: string): Promise<TrialStat[]> {
  const rows = (await listTrials(env.DB, slug)).filter((r) => r.status === 'posted' && r.publish_id);
  const out: TrialStat[] = [];
  for (const r of rows.slice(0, 40)) {
    const a = await postAnalytics(env as ZernioEnv, r.publish_id);
    const m = a.ok ? a.metrics : {};
    const num = (k: string) => (typeof m[k] === 'number' ? (m[k] as number) : null);
    const watch = num('igReelsAvgWatchTime');
    out.push({
      slug: r.slug, n: r.n, kind: r.kind, format: r.format, line: r.line, ending: r.ending ?? '', scheduled_for: r.scheduled_for,
      views: num('views'), reach: num('reach'), skip_rate: num('reelsSkipRate'), avg_watch_seconds: watch === null ? null : Math.round(watch / 100) / 10,
      likes: num('likes'), shares: num('shares'), saves: num('saves'), comments: num('comments'), follows: num('follows'),
      ...(a.ok ? {} : { note: a.message }),
    });
  }
  return out.sort((x, y) => (x.slug === y.slug ? x.n - y.n : x.slug < y.slug ? -1 : 1));
}

/**
 * Put a trial back to "ready" when its post never went out (still scheduled, or refused by Instagram), removing the
 * unpublished post from Zernio. A trial that was published is never touched: published trials are kept.
 */
export async function resetTrial(env: VideoEnv, slug: string, n: number): Promise<{ ok: true } | { ok: false; message: string }> {
  const row = await getTrial(env.DB, slug, n);
  if (!row || row.status !== 'posted') return { ok: false, message: 'no scheduled trial with that number' };
  const z = env as ZernioEnv;
  const post = await getPost(z, row.publish_id);
  const p = post.ok ? (((post.post as { post?: unknown }).post ?? post.post) as { status?: string; platforms?: { status?: string }[] }) : null;
  if (!p) return { ok: false, message: post.ok ? 'could not read the post' : post.message };
  if (p.status === 'published' || (p.platforms ?? []).some((x) => x.status === 'published')) return { ok: false, message: 'this trial was published; published trials are kept' };
  const gone = await deletePost(z, row.publish_id);
  if (!gone.ok && !/404/.test(gone.message)) return gone;
  await env.DB.prepare("UPDATE video_trials SET status = 'ready', publish_id = '', scheduled_for = '', updated_at = datetime('now') WHERE id = ?").bind(row.id).run();
  return { ok: true };
}

// ---- The daily loop ----

const madridDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const madridClock = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
/** When a batch goes out, Madrid time. The owner, 23 Nov 2026: 21:00, the hour at which tests reached about ten times the viewers of 08:00 or 18:00. */
const TRIAL_TIME = '21:00';

type TrialAutoEnv = VideoEnv & { TRIALS_AUTO?: string; TRIALS_SKIP?: string; TRIALS_MODE?: string };

/**
 * What the morning workflow should render: the video that was published yesterday (Madrid time), with a fresh batch
 * (TRIALS_MODE "tests": a new opening shot, the Google voice, a short cut; otherwise two openings and one ending)
 * unless that video already has trials.
 */
export async function nextTrialBatch(env: TrialAutoEnv): Promise<{ slug: string | null; reason: string; jobs: { n: number; job: ReturnType<typeof trialJob> }[] }> {
  if (env.TRIALS_AUTO !== 'true') return { slug: null, reason: 'TRIALS_AUTO is not "true"', jobs: [] };
  // Yesterday's reel first. When it cannot be used (it is on the skip list), or the job ran late or failed on an
  // earlier day, fall back to the newest reel of the last four days that has no batch yet, so a night is not lost.
  const skip = (env.TRIALS_SKIP ?? '').split(',').map((s) => s.trim());
  const recent = (await recentPublished(env as ZernioEnv, 40)).filter((p) => p.video && p.at);
  const today = madridDay(new Date());
  let slug = '';
  let skipped = '';
  for (let back = 1; back <= 4 && !slug; back++) {
    const day = madridDay(new Date(Date.now() - back * 24 * 3600_000));
    if (day === today) continue;
    for (const p of recent.filter((x) => madridDay(new Date(x.at as string)) === day)) {
      const row = await env.DB.prepare('SELECT slug FROM videos WHERE publish_id = ?').bind(`zernio:${p.id}`).first<{ slug: string }>();
      if (!row) continue;
      if (skip.includes(row.slug)) { skipped = skipped || row.slug; continue; }
      const had = await listTrials(env.DB, row.slug);
      // yesterday's reel is always taken; an older one when it has no batch yet, or a batch written but never rendered
      if (back === 1 || !had.length || had.some((r) => r.status === 'written')) { slug = row.slug; break; }
    }
  }
  if (!slug) return { slug: skipped || null, reason: skipped ? 'this video is on the skip list (its raw clips are not clean) and no earlier reel is waiting for a batch' : 'no video of ours from the last four days is waiting for a batch', jobs: [] };
  const existing = await listTrials(env.DB, slug);
  if (!existing.length) {
    // TRIALS_MODE "shot": the original beside a new opening shot. "tests": new opening shot, Google voice, short cut. Anything else: two openings and one ending.
    const written = env.TRIALS_MODE === 'shot' ? await writeTests(env, slug, 'shot') : env.TRIALS_MODE === 'tests' ? await writeTests(env, slug) : await writeTrials(env, slug, 2, 1);
    if (!written.ok) return { slug, reason: `writing failed: ${written.message}`, jobs: [] };
  }
  const jobs = await trialJobs(env, slug);
  return { slug, reason: jobs.length ? 'render these' : 'this video already has its trials', jobs };
}

/** Schedule every rendered ("ready") trial of a video for the next 21:00 (Madrid), two minutes apart. */
export async function autoPostTrials(env: TrialAutoEnv, slug: string): Promise<{ ok: boolean; posted: { n: number; when: string }[]; errors: string[] }> {
  if (env.TRIALS_AUTO !== 'true') return { ok: false, posted: [], errors: ['TRIALS_AUTO is not "true"'] };
  const ready = (await listTrials(env.DB, slug)).filter((r) => r.status === 'ready');
  if (!ready.length) return { ok: false, posted: [], errors: ['nothing rendered is waiting'] };
  const now = new Date();
  // today when that hour is still at least a quarter of an hour away, otherwise tomorrow
  const day = madridClock(new Date(now.getTime() + 15 * 60_000)) < TRIAL_TIME && madridDay(new Date(now.getTime() + 15 * 60_000)) === madridDay(now) ? madridDay(now) : madridDay(new Date(now.getTime() + 24 * 3600_000));
  const [h, m] = TRIAL_TIME.split(':').map(Number);
  const posted: { n: number; when: string }[] = [];
  const errors: string[] = [];
  for (const [i, r] of ready.entries()) {
    const minutes = h * 60 + m + i * 2;
    const when = `${day}T${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00`;
    const res = await postTrial(env, slug, r.n, when, 'reels_tab');
    if (res.ok) posted.push({ n: r.n, when });
    else errors.push(`trial ${r.n}: ${res.message}`);
  }
  return { ok: !errors.length, posted, errors };
}
