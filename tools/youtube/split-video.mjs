/*
 * Turns a gig's footage into one YouTube-ready MP4 per song, each with the
 * overlay faded in over its opening, driven by that gig's split-video.csv. The
 * footage is either one whole-concert recording that gets cut up, or one camera
 * file per song.
 *
 *   node tools/youtube/split-video.mjs "2026-07-11 Sierning"   # that gig
 *   node tools/youtube/split-video.mjs                          # newest gig
 *   node tools/youtube/split-video.mjs --images-only            # overlays, no video
 *   node tools/youtube/split-video.mjs --force                  # rebuild everything
 *
 * split-video.csv is semicolon-delimited with the header
 *
 *   from;until;title;artist;location;date
 *
 * The recording is the gig folder's numbered AVCHD segments (00000.MTS, …):
 * the camera splits one continuous take at its 2 GB file limit, so sorted by
 * name and laid end to end they form a single timeline. `from` and `until` are
 * timestamps into that combined timeline, written as seconds, M:SS, MM:SS or
 * H:MM:SS, each with an optional .ms fraction. Rows whose timestamps are still
 * empty are reported and skipped rather than treated as errors, so the file can
 * be filled in song by song while scrubbing through the recording.
 *
 * A gig filmed song by song instead adds a `file` column (any position):
 *
 *   file;from;until;title;artist;location;date
 *   cream - prince.MP4;;;Cream;Prince;GH Klein Rohr;21. November 2026
 *
 * A row with a file name takes its picture and sound from that file in the gig
 * folder, and its `from`/`until` count from the start of that file instead. Both
 * may stay empty, meaning the whole file; fill them in to trim a count-in or the
 * applause. Rows without a file still cut from the recording, so one CSV can mix
 * both.
 *
 * An optional `thumb` column picks a frame for the YouTube thumbnail, counted the
 * same way as from/until. It becomes "<Title> - The Bumblebees.jpg" (1280×720)
 * next to the video: that frame under the same overlay. Thumbnails are also
 * made under --images-only whenever the footage is there, so they can be picked
 * and redone without encoding a single video. Every other %column% token in video-overlay.svg is replaced with the
 * row's value, exactly as create-video-from-mp3.mjs does for covers. The template
 * is the gig folder's own video-overlay.svg when it has one, else the shared
 * tools/youtube/ one.
 *
 * Each row becomes <gig>/out/split-video/"<Title> - The Bumblebees.mp4": the
 * row's range of its source, with the rendered overlay faded in over
 * the opening, held, and faded out (FADE_IN/HOLD/FADE_OUT below). Each tool
 * owns a subfolder of out/, keeping these clear of the identically-named
 * still-image MP4s from create-video-from-mp3.mjs.
 *
 * The overlay's bee and wordmark are injected from src/assets/logo/ at build
 * time — the template only carries placeholder hrefs — so the site and the
 * videos can never disagree about the logo.
 *
 * --images-only stops after rendering the overlay PNGs and does not need the
 * footage to exist. Without a probeable source the title is fitted against
 * the template's full 1920 px width instead of the source's visible frame
 * width, which is close enough for proofing the design.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Resvg } from '@resvg/resvg-js';

import { encode, probeVideo } from './lib/ffmpeg.mjs';
import { loadFonts } from './lib/fonts.mjs';
import { listGigs } from './lib/gigs.mjs';
import { readRows } from './lib/csv.mjs';
import { outputName } from './lib/naming.mjs';
import { at, YOUTUBE_DIR } from './lib/paths.mjs';
import {
  makeMeasurer,
  readTextOf,
  setAttr,
  setFontSize,
  setImageHref,
  substituteRow,
  toDataUri,
} from './lib/svg.mjs';

/* Air between the rule's underside and the tops of the title's capitals, at the
 * title's authored size. A shrunk title gets proportionally less: the gap is
 * part of the title block's look, and held constant it reads ever larger as the
 * letters get smaller. */
const RULE_GAP = 24;

const CSV_NAME = 'split-video.csv';
const TEMPLATE_NAME = 'video-overlay.svg';
const LOGOS = [
  ['bee', at('src/assets/logo/bee.svg')],
  ['wordmark', at('src/assets/logo/wordmark.svg')],
];

/* The overlay is authored on a 1920×1080 canvas with 120 px of air on the left;
 * text must also stay 120 px clear of the frame's right edge. */
const WIDTH = 1920;
const MARGIN = 120;

/* Seconds of overlay at the start of every song: fade in, hold, fade out. */
const FADE_IN = 0.5;
const HOLD = 5;
const FADE_OUT = 1;

const args = process.argv.slice(2);
const force = args.includes('--force');
const imagesOnly = args.includes('--images-only');
const requested = args.find((a) => !a.startsWith('--'));

/* A mistyped flag would otherwise be ignored, and the cost of that is a full
 * re-encode of every song before anyone notices. */
const unknown = args.filter((a) => a.startsWith('--') && !['--force', '--images-only'].includes(a));
if (unknown.length > 0) {
  console.error(
    `Unknown option${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}\n` +
      `Usage: node tools/youtube/split-video.mjs [gig folder] [--images-only] [--force]`,
  );
  process.exit(1);
}

/* ---------------------------------------------------------------- gig folder */

const gigFolders = listGigs(CSV_NAME);
const gigName = requested ?? gigFolders.at(-1);

if (!gigName) {
  console.error(`No gig folder with a ${CSV_NAME} found in ${YOUTUBE_DIR}`);
  process.exit(1);
}

const gigDir = join(YOUTUBE_DIR, gigName);
const csvPath = join(gigDir, CSV_NAME);

if (!existsSync(csvPath)) {
  console.error(`No ${CSV_NAME} in ${gigDir}\nAvailable gigs: ${gigFolders.join(', ') || '(none)'}`);
  process.exit(1);
}

/* A gig can bring its own overlay — e.g. to mark a different event — by placing
 * a video-overlay.svg next to its CSV; every other gig keeps the shared one, so
 * re-rendering an older gig never picks up a newer gig's design. */
const gigTemplate = join(gigDir, TEMPLATE_NAME);
const TEMPLATE = existsSync(gigTemplate) ? gigTemplate : join(YOUTUBE_DIR, TEMPLATE_NAME);

const songs = readRows(csvPath);

if (songs.length === 0) {
  console.error(`${csvPath} has a header but no songs.`);
  process.exit(1);
}

/* Only rows without a file of their own, and with timestamps filled in, cut
 * from the continuous recording — a gig filmed song by song has no .MTS at all. */
const needsRecording = songs.some((s) => !s.file && (s.from || s.until));

const segmentNames = readdirSync(gigDir)
  .filter((name) => /\.mts$/i.test(name))
  .sort();

if (!imagesOnly && needsRecording && segmentNames.length === 0) {
  console.error(`No .MTS files in ${gigDir} — nothing to split.`);
  process.exit(1);
}

const outDir = join(gigDir, 'out', 'split-video');
mkdirSync(outDir, { recursive: true });

/* --------------------------------------------------------------------- source */

/*
 * Each segment's start offset on the combined timeline is the sum of the
 * durations before it, so every segment must probe cleanly — a bad duration
 * would silently shift every later song's cut. --images-only tolerates missing
 * or unreadable segments because it never touches the timeline.
 */
let clock = 0;
const segments = [];
for (const name of segmentNames) {
  const path = join(gigDir, name);
  const info = probeVideo(path);
  if (info === null || info.duration === null) {
    if (imagesOnly) continue;
    console.error(`ffprobe could not read ${path}`);
    process.exit(1);
  }
  segments.push({ path, start: clock, ...info });
  clock += info.duration;
}
const totalDuration = segments.length > 0 ? clock : null;

const video = segments[0] ?? null;

/* Mixed geometry would mean the segments are not one continuous take — the
 * concat below would produce garbage, so refuse rather than guess. */
const odd = segments.find(
  (s) => s.width !== video?.width || s.height !== video?.height || s.sar !== video?.sar,
);
if (!imagesOnly && odd) {
  console.error(`${odd.path} is ${odd.width}×${odd.height}, but the recording starts at ${video.width}×${video.height}.`);
  process.exit(1);
}

/*
 * Each song's source decides its geometry, and what matters is the picture the
 * viewer sees, not the stored frame: the AVCHD camera records 1440×1080 with 4:3
 * pixels that players stretch to 1920×1080. Text may only run to that *display*
 * width, scaled to the overlay's 1080-line canvas — a narrower source would
 * lose the overlay's right side at the frame edge (by design, everything it
 * draws is left-aligned), a 16:9 one gets the full 1920 at any resolution.
 */
const maxTextWidthFor = (info) =>
  (info ? Math.round((info.width * info.sar * 1080) / info.height) : WIDTH) - MARGIN * 2;

/* ---------------------------------------------------------------------- fonts */

let font;
try {
  font = await loadFonts();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const { inkBox, measure, fitFontSize } = makeMeasurer(font);

/* ------------------------------------------------------------------- template */

let template = readFileSync(TEMPLATE, 'utf8');
for (const [id, path] of LOGOS) {
  if (!existsSync(path)) {
    console.error(`Missing logo ${path}`);
    process.exit(1);
  }
  template = setImageHref(template, id, toDataUri(path));
}

/* A template edit that breaks the id-matching regex would otherwise render every
 * video without its logos and nobody would notice until after upload. Each
 * injected tag carries the URI twice, as href and xlink:href. */
const injected = template.split('data:image/svg+xml').length - 1;
if (injected !== LOGOS.length * 2) {
  console.error(
    `${TEMPLATE} lost its logo slots — expected <image> tags with ids ` +
      `${LOGOS.map(([id]) => `"${id}"`).join(' and ')}.`,
  );
  process.exit(1);
}

/* Read from the template rather than duplicated here, so re-authoring the
 * overlay cannot silently desync the rule placement. */
const titleBaseline = Number(template.match(/<text[^>]*id="song-title"[^>]*?\sy="([\d.]+)"/)?.[1] ?? 850);
const ruleHeight = Number(template.match(/<rect[^>]*id="rule"[^>]*?\sheight="([\d.]+)"/)?.[1] ?? 3);

/*
 * The footer is authored as venue | dot | date with hardcoded positions that only
 * suit one venue length. The line is left-aligned, so it just flows: the dot goes
 * a gap after the measured venue text and the date a gap after the dot.
 */
const FOOTER = {
  family: "'Barlow Condensed', 'Arial Narrow', sans-serif",
  size: 34,
  spacing: 3.4,
  gap: 24,
};

const flowFooter = (svg) => {
  const venue = measure(readTextOf(svg, 'venue'), FOOTER.family, FOOTER.size, FOOTER.spacing);
  if (venue === 0) return svg;
  const dot = MARGIN + venue + FOOTER.gap;
  const placed = setAttr(svg, 'dot', 'cx', Math.round(dot * 10) / 10);
  return setAttr(placed, 'date', 'x', Math.round((dot + FOOTER.gap) * 10) / 10);
};

/* ----------------------------------------------------------------- timestamps */

/* Seconds, M:SS, MM:SS or H:MM:SS, optional .ms — returns seconds or null. The
 * two leading groups are both optional, so whichever ones matched are read from
 * the right: the last is minutes, the one before it hours. */
const parseTimestamp = (s) => {
  const match = /^(?:(\d+):)?(?:(\d{1,2}):)?(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (!match) return null;
  const [, first, second, secondsPart] = match;
  const seconds = Number.parseFloat(secondsPart);
  const minutes = Number.parseInt(second ?? first ?? '0', 10);
  const hours = second === undefined ? 0 : Number.parseInt(first ?? '0', 10);
  if (seconds >= 60 || (second !== undefined && minutes >= 60)) return null;
  return hours * 3600 + minutes * 60 + seconds;
};

/*
 * ffmpeg input arguments that read `length` seconds starting `at` seconds into a
 * song's source. A song file is read directly; the recording goes through the
 * concat demuxer over just the segments the range touches, with the seek
 * re-based to the first of them. Returns the throwaway list file (or null) for
 * the caller to delete once ffmpeg is done with it.
 */
const openSource = (song, source, at, length, listPath) => {
  const span = ['-t', length.toFixed(3)];
  if (song.file) return { args: ['-ss', at.toFixed(3), ...span, '-i', source.path], list: null };
  const used = segments.filter((s) => s.start < at + length && s.start + s.duration > at);
  writeFileSync(
    listPath,
    used.map((s) => `file '${s.path.replaceAll('\\', '/').replaceAll("'", "'\\''")}'\n`).join(''),
  );
  return {
    args: ['-f', 'concat', '-safe', '0', '-ss', (at - used[0].start).toFixed(3), ...span, '-i', listPath],
    list: listPath,
  };
};

const clockTime = (seconds) => {
  const h = Math.floor(seconds / 3600);
  const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
  const s = String(Math.floor(seconds % 60)).padStart(2, '0');
  return `${h}:${m}:${s}`;
};

/* ---------------------------------------------------------------------- songs */

const templateMtime = statSync(TEMPLATE).mtimeMs;
const csvMtime = statSync(csvPath).mtimeMs;
const logoMtimes = LOGOS.map(([, path]) => statSync(path).mtimeMs);
const segmentMtimes = segments.map(({ path }) => statSync(path).mtimeMs);

const summary = [];
const seenNames = new Set();
const ranges = [];

for (const song of songs) {
  if (!song.title) {
    console.error(`  ! (untitled): row has no title, so its output cannot be named`);
    process.exitCode = 1;
    continue;
  }

  /*
   * Where the picture comes from: the row's own file, or a range of the gig's
   * continuous recording. --images-only tolerates a missing or unreadable file
   * the same way it tolerates missing segments — it never touches the footage.
   */
  let source;
  if (song.file) {
    const path = join(gigDir, song.file);
    const info = existsSync(path) ? probeVideo(path) : null;
    if (!imagesOnly && (info === null || info.duration === null)) {
      const why = existsSync(path) ? 'ffprobe could not read' : 'no such file';
      console.error(`  ! ${song.title}: ${why} ${path}`);
      process.exitCode = 1;
      continue;
    }
    source = { path, info, duration: info?.duration ?? null, label: song.file };
  } else {
    /* Empty timestamps are how a half-filled setlist looks while scrubbing
     * through the recording, so they are a notice rather than an error. */
    if (!song.from && !song.until) {
      summary.push(`  ~ ${song.title} — from/until not filled in yet`);
      continue;
    }
    source = { path: null, info: video, duration: totalDuration, label: 'the recording' };
  }

  /* A song file's empty from/until mean its start and end. An unknown end only
   * happens under --images-only with the file absent, where nothing is cut. */
  const from = song.from ? parseTimestamp(song.from) : song.file ? 0 : null;
  const until = song.until
    ? parseTimestamp(song.until)
    : song.file
      ? (source.duration ?? Number.POSITIVE_INFINITY)
      : null;

  if (from === null || until === null) {
    const bad = from === null ? `from "${song.from}"` : `until "${song.until}"`;
    console.error(`  ! ${song.title}: cannot read ${bad} — use seconds, M:SS, MM:SS or H:MM:SS`);
    process.exitCode = 1;
    continue;
  }
  if (until <= from) {
    console.error(`  ! ${song.title}: until (${song.until || 'end'}) is not after from (${song.from || 'start'})`);
    process.exitCode = 1;
    continue;
  }
  if (source.duration !== null && until > source.duration + 0.5) {
    console.error(
      `  ! ${song.title}: until (${song.until}) is past the end of ${source.label} (${clockTime(source.duration)})`,
    );
    process.exitCode = 1;
    continue;
  }

  /* Neighbouring songs legitimately share a little applause or a segue, so an
   * overlap is pointed out rather than refused. Song files each have their own
   * timeline, so only cuts from the shared recording can overlap. */
  const overlap = !song.file && ranges.find((r) => from < r.until && until > r.from);
  if (overlap) {
    console.warn(`  ? ${song.title}: overlaps ${overlap.title} (${song.from}–${song.until})`);
  }

  const stem = outputName(song.title);
  const png = join(outDir, `${stem}.png`);
  const mp4 = join(outDir, `${stem}.mp4`);
  const partial = join(outDir, `${stem}.part.mp4`);

  /* Two rows that reduce to the same name would have the second quietly replace
   * the first. */
  if (seenNames.has(stem)) {
    console.error(`  ! ${song.title}: an earlier row already writes "${stem}.mp4"`);
    process.exitCode = 1;
    continue;
  }
  seenNames.add(stem);
  if (!song.file) ranges.push({ from, until, title: song.title });

  /* The thumbnail frame, counted like from/until: into the song's own file, or
   * into the recording's combined timeline. A bad value costs the thumbnail
   * only, never the video. */
  let thumbAt = null;
  if (song.thumb) {
    thumbAt = parseTimestamp(song.thumb);
    if (thumbAt === null || (source.duration !== null && thumbAt >= source.duration)) {
      console.error(`  ! ${song.title}: thumb "${song.thumb}" is not a time inside ${source.label}`);
      process.exitCode = 1;
      thumbAt = null;
    }
  }
  /* Grabbing the frame needs the footage, so --images-only without it simply
   * renders no thumbnail. */
  const canThumb = thumbAt !== null && (song.file ? source.info !== null : segments.length > 0);
  const jpg = join(outDir, `${stem}.jpg`);

  /* Decided before rendering, not after, because the target is rewritten on every
   * run and comparing against it afterwards would never let anything skip. The
   * logos count as inputs because they are injected into every overlay. A stale
   * or missing thumbnail alone re-renders the overlay and thumbnail, never the
   * (much slower) video. */
  const target = imagesOnly ? png : mp4;
  const inputs = [templateMtime, csvMtime, ...logoMtimes];
  if (!imagesOnly) inputs.push(...(song.file ? [statSync(source.path).mtimeMs] : segmentMtimes));

  let videoUpToDate = false;
  if (!force && existsSync(target)) {
    const built = statSync(target).mtimeMs;
    if (inputs.every((changed) => built > changed)) {
      const thumbBuilt = existsSync(jpg) ? statSync(jpg).mtimeMs : 0;
      if (!canThumb || inputs.every((changed) => thumbBuilt > changed)) {
        summary.push(`  = ${song.title} — up to date`);
        continue;
      }
      videoUpToDate = true;
    }
  }

  let svg = substituteRow(template, song);

  for (const [id, family, size, spacing] of [
    ['song-title', 'Anton, Impact, sans-serif', 142, 0.7],
    ['original-artist', "'Barlow Condensed', 'Arial Narrow', sans-serif", 44, 2.6],
  ]) {
    const text = readTextOf(svg, id);
    const fitted = fitFontSize(text, family, size, spacing, maxTextWidthFor(source.info));
    if (fitted !== size) svg = setFontSize(svg, id, fitted);

    /* The rule above the title matches exactly the title's rendered box —
     * measured after fitting, since a shrunk title is both narrower and shorter
     * than the authored size suggests. The title hangs from a fixed baseline,
     * so when it shrinks its cap tops sit lower; the rule follows them down
     * instead of floating at its authored height with a widening gap. */
    if (id === 'song-title') {
      const box = inkBox(text, family, fitted, spacing);
      if (box.width > 0) {
        svg = setAttr(svg, 'rule', 'width', Math.round(box.width * 10) / 10);
        /* Anchored to cap height, not to the line's own tallest ink: glyphs
         * like parentheses overshoot the capitals in Anton, and a rule keyed
         * to them would float visibly higher above the letters. */
        const capTop = titleBaseline - inkBox('H', family, fitted, 0).ascent;
        const gap = RULE_GAP * (fitted / size);
        svg = setAttr(svg, 'rule', 'y', Math.round((capTop - gap - ruleHeight) * 10) / 10);
      }
    }
  }

  svg = flowFooter(svg);

  /* No opaque background and semi-transparent scrim stops: the PNG keeps real
   * alpha (resvg's canvas is transparent), which the fade below relies on. */
  writeFileSync(png, new Resvg(svg, { font, fitTo: { mode: 'width', value: WIDTH } }).render().asPng());

  /*
   * YouTube thumbnail: the chosen frame under the same overlay, at YouTube's
   * recommended 1280×720. The frame is first brought to the overlay's 1920×1080
   * display size — setsar=1 bakes in the AVCHD camera's stretch — so the overlay
   * sits exactly where it does in the video.
   */
  let thumbNote = '';
  if (canThumb) {
    const grab = openSource(song, source, thumbAt, 1, join(outDir, `${stem}.thumb.txt`));
    const partialJpg = join(outDir, `${stem}.part.jpg`);
    const shot = encode(
      [
        '-y',
        ...grab.args,
        '-i', png,
        '-filter_complex', '[0:v:0]scale=1920:1080,setsar=1[f];[f][1:v]overlay=0:0,scale=1280:720',
        '-frames:v', '1', '-update', '1', '-q:v', '2',
        partialJpg,
      ],
      partialJpg,
      jpg,
    );
    if (grab.list) rmSync(grab.list, { force: true });
    if (shot.ok) {
      thumbNote = `, ${stem}.jpg`;
    } else {
      console.error(`  ! ${song.title}: thumbnail failed\n${shot.detail}`);
      process.exitCode = 1;
    }
  }

  if (imagesOnly || videoUpToDate) {
    const what = videoUpToDate ? 'video up to date' : `${stem}.png, ${(statSync(png).size / 1024).toFixed(0)} kB`;
    summary.push(`  + ${song.title} — ${what}${thumbNote}`);
    continue;
  }

  /*
   * One pass per song (openSource above picks the file or the segments). -ss
   * before -i seeks fast (keyframe, then decode-and-discard) and is
   * frame-accurate because everything is re-encoded anyway; it also resets
   * timestamps to zero, so the fade times below are song-relative. The concat
   * demuxer only reads its entries from a file, hence the throwaway list.
   *
   * Streams are picked by index, not by type: newer cameras embed a small MJPEG
   * preview as a second video stream next to the real one, plus data tracks
   * (timecode, metadata) that must not be carried over.
   *
   * The overlay PNG needs -loop 1: a single frame reaches EOF immediately and
   * fade would have nothing left to fade. `alpha=1` animates only the alpha
   * plane — hence the explicit format=rgba first — so the scrim fades as a
   * whole instead of blending to black. The scale squeezes the square-pixel
   * overlay into the source's storage pixels — its line count, and 1/sar
   * horizontally — so that the player's display stretch undoes the squeeze
   * instead of distorting the artwork; pinned at 0:0, whatever sticks out
   * past the source's right edge is clipped by overlay itself. eof_action=pass
   * plus the enable window keeps the main video untouched once the overlay has
   * fully faded, and enable also skips the per-frame compositing cost for the
   * rest of the song.
   *
   * Real footage, so none of the still-image tricks from create-video-from-mp3
   * apply: default GOP, no stillimage tune. crf 19 is generous against the
   * camera's source bitrate, and the output keeps the source's resolution, 4K
   * included. 10-bit sources are SDR (bt709) here and come down to 8-bit
   * yuv420p, which every player decodes. The AVCHD camera records 5.1 AC-3,
   * which is really just its built-in mics; everything is downmixed to stereo
   * and re-encoded to the same 192k AAC the other tool uses — 192k spread over
   * six channels would be the worse trade.
   */
  const input = openSource(song, source, from, until - from, join(outDir, `${stem}.segments.txt`));

  const { height, sar } = source.info;
  const overlayEnd = FADE_IN + HOLD + FADE_OUT;
  const overlayWidth = 2 * Math.round((WIDTH * (height / 1080)) / sar / 2);
  const filter =
    `[1:v]format=rgba,scale=${overlayWidth}:${height},` +
    `fade=t=in:st=0:d=${FADE_IN}:alpha=1,` +
    `fade=t=out:st=${FADE_IN + HOLD}:d=${FADE_OUT}:alpha=1[ov];` +
    `[0:v:0][ov]overlay=0:0:eof_action=pass:enable='lte(t,${overlayEnd + 0.1})'[v]`;

  const result = encode(
    [
      '-y',
      ...input.args,
      '-loop', '1', '-framerate', '30', '-i', png,
      '-filter_complex', filter,
      '-map', '[v]', '-map', '0:a:0',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '19',
      '-profile:v', 'high', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000',
      '-movflags', '+faststart',
      partial,
    ],
    partial,
    mp4,
  );
  if (input.list) rmSync(input.list, { force: true });

  if (!result.ok) {
    console.error(`  ! ${song.title}: ffmpeg failed\n${result.detail}`);
    process.exitCode = 1;
    continue;
  }

  const mb = (statSync(mp4).size / 1024 / 1024).toFixed(1);
  summary.push(`  + ${song.title} — ${stem}.mp4, ${mb} MB${thumbNote}`);
}

const heading = `${gigName} — ${songs.length} song${songs.length === 1 ? '' : 's'}`;
console.log([heading, ...summary].join('\n'));
