#!/usr/bin/env node

const fs = require('fs');

const inputFile = process.argv[2] || 'target/messages.jsonl';
const outputFile = process.argv[3] || 'target/codes.csv';

// ---------------------------------------------------------------------------
// Progress / loading indicator
// ---------------------------------------------------------------------------
const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const useTTY = process.stderr.isTTY;

function renderProgress(label, current, total) {
  if (!useTTY) return;
  const frame = spinnerFrames[current % spinnerFrames.length];
  const pct = total ? Math.floor((current / total) * 100) : 0;
  process.stderr.write(`\r${frame} ${label} ${current}/${total} (${pct}%)   `);
}

function clearProgress() {
  if (useTTY) process.stderr.write('\r' + ' '.repeat(60) + '\r');
}

// ---------------------------------------------------------------------------
// Code extraction
// ---------------------------------------------------------------------------
// Extract all codes from a message: bot codes, JS_ codes, and emoji sequences.
function extractCodes(text) {
  const codes = [];

  // bot codes: botname_textcode. Suffixes can be mixed case
  // (showfilesbot_1D_x1z7..., QingYou1bot_XXXX-XXXX-XXXX_1v0p0d).
  codes.push(...(text.match(/[A-Za-z0-9]+bot_[A-Za-z0-9_-]+/g) || []));

  // JS_ codes: JS_ followed by 16 alphanumeric chars
  codes.push(...(text.match(/\bJS_[A-Z0-9]{16}\b/g) || []));

  // emoji codes: 10+ consecutive emojis
  codes.push(...extractEmojiSequences(text));

  return codes;
}

// Extract contiguous emoji sequences >= 10 emojis
function extractEmojiSequences(text) {
  const sequences = [];

  // Regex to match all emoji surrogate pairs
  const emojiRe = /[\uD83C-\uDBFF\uDC00-\uDFFF]/g;

  let match;
  let lastEnd = -1;
  let seqStart = -1;
  let seqCount = 0;

  while ((match = emojiRe.exec(text)) !== null) {
    const idx = match.index;

    // Check if this is a low surrogate (part of previous emoji)
    const isLowSurrogate = idx > 0 &&
      text[idx - 1].codePointAt(0) >= 0xD800 &&
      text[idx - 1].codePointAt(0) <= 0xDBFF;

    if (!isLowSurrogate) {
      // New emoji found
      if (seqStart === -1) {
        seqStart = idx;
        seqCount = 1;
      } else if (idx === lastEnd) {
        // Contiguous with previous emoji
        seqCount++;
      } else {
        // Gap found - save previous sequence if >= 10 emojis
        if (seqCount >= 10) {
          sequences.push(text.slice(seqStart, lastEnd));
        }
        seqStart = idx;
        seqCount = 1;
      }
    }
    lastEnd = idx + match[0].length;
  }

  // Check final sequence
  if (seqCount >= 10 && seqStart !== -1) {
    sequences.push(text.slice(seqStart, lastEnd));
  }

  return sequences;
}

// ---------------------------------------------------------------------------
// Load existing output (idempotent / append mode)
// ---------------------------------------------------------------------------
const codesMap = new Map(); // code -> first date
let existingCount = 0;

if (fs.existsSync(outputFile)) {
  const existing = fs.readFileSync(outputFile, 'utf8')
    .split('\n')
    .filter(line => line.trim());

  for (const line of existing) {
    // Skip header
    if (line === 'date,code') continue;
    const comma = line.indexOf(',');
    if (comma === -1) continue;
    const date = line.slice(0, comma);
    const code = line.slice(comma + 1);
    if (code && !codesMap.has(code)) {
      codesMap.set(code, date);
      existingCount++;
    }
  }
  console.error(`Loaded ${existingCount} existing codes from ${outputFile}`);
}

// ---------------------------------------------------------------------------
// Parse input
// ---------------------------------------------------------------------------
const lines = fs.readFileSync(inputFile, 'utf8')
  .split('\n')
  .filter(line => line.trim());

const total = lines.length;
let added = 0;
const occurrences = new Map(); // code -> total times posted (across all messages)

for (let i = 0; i < total; i++) {
  if (i % 100 === 0 || i === total - 1) {
    renderProgress('Scanning messages', i + 1, total);
  }

  let msg;
  try {
    msg = JSON.parse(lines[i]);
  } catch {
    continue; // skip malformed lines
  }

  const text = msg.text || '';
  const date = msg.date
    ? new Date(msg.date * 1000).toISOString().split('T')[0]
    : '';

  for (const code of extractCodes(text)) {
    occurrences.set(code, (occurrences.get(code) || 0) + 1);
    if (!codesMap.has(code)) {
      codesMap.set(code, date);
      added++;
    }
  }
}

clearProgress();

// ---------------------------------------------------------------------------
// Drop truncated bot codes left in the CSV by an older uppercase-only regex.
// A stored code X is truncated when another code starts with X and the next
// char is lowercase. The full code inherits the earlier date.
// ---------------------------------------------------------------------------
let pruned = 0;
const botCodes = [...codesMap.keys()].filter(c => c.includes('bot_'));
for (const short of botCodes) {
  const full = botCodes.find(c => c.length > short.length &&
    c.startsWith(short) && /[a-z]/.test(c[short.length]));
  if (!full) continue;
  const shortDate = codesMap.get(short);
  const fullDate = codesMap.get(full);
  if (shortDate && (!fullDate || shortDate < fullDate)) codesMap.set(full, shortDate);
  codesMap.delete(short);
  pruned++;
}
if (pruned) console.error(`Removed ${pruned} truncated codes`);

function classify(code) {
  if (/bot_/.test(code)) return 'bot';
  if (/^JS_[A-Z0-9]{16}$/.test(code)) return 'js';
  return 'emoji';
}

// ---------------------------------------------------------------------------
// Write output (full rewrite of the deduplicated, sorted set)
// ---------------------------------------------------------------------------
const codesArray = Array.from(codesMap.entries()).sort((a, b) => {
  if (a[1] !== b[1]) return a[1].localeCompare(b[1]);
  return a[0].localeCompare(b[0]);
});

const csv = 'date,code\n' + codesArray.map(([code, date]) => `${date},${code}`).join('\n');
fs.writeFileSync(outputFile, csv);

// ---------------------------------------------------------------------------
// Write codes.txt files: codes only, one per line (same sorted order).
// A combined file plus one per category, next to the CSV output.
// ---------------------------------------------------------------------------
const path = require('path');
const outDir = path.dirname(outputFile);
const codesTxtPath = (suffix) =>
  path.join(outDir, suffix ? `codes.${suffix}.txt` : 'codes.txt');

const allCodes = codesArray.map(([code]) => code);
const byKind = { bot: [], js: [], emoji: [] };
for (const code of allCodes) byKind[classify(code)].push(code);

const writeLines = (file, arr) =>
  fs.writeFileSync(file, arr.length ? arr.join('\n') + '\n' : '');

writeLines(codesTxtPath(), allCodes);
writeLines(codesTxtPath('bot'), byKind.bot);
writeLines(codesTxtPath('js'), byKind.js);
writeLines(codesTxtPath('emoji'), byKind.emoji);

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

// Bot name from a bot code: everything before the first "_"
function botName(code) {
  const i = code.indexOf('_');
  return i === -1 ? code : code.slice(0, i);
}

let botTotal = 0;
let jsTotal = 0;
let emojiTotal = 0;
const perDay = new Map();   // date -> count
const perBot = new Map();   // bot name -> count

for (const [code, date] of codesMap) {
  const kind = classify(code);
  if (kind === 'bot') {
    botTotal++;
    perBot.set(botName(code), (perBot.get(botName(code)) || 0) + 1);
  } else if (kind === 'js') {
    jsTotal++;
  } else {
    emojiTotal++;
  }
  if (date) perDay.set(date, (perDay.get(date) || 0) + 1);
}

const dayEntries = [...perDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
const dayCounts = dayEntries.map(([, c]) => c);
const activeDays = dayEntries.length;
const totalDated = dayCounts.reduce((s, c) => s + c, 0);
const avgPerDay = activeDays ? totalDated / activeDays : 0;

let maxDay = ['-', 0];
let minDay = ['-', Infinity];
for (const [d, c] of dayEntries) {
  if (c > maxDay[1]) maxDay = [d, c];
  if (c < minDay[1]) minDay = [d, c];
}
if (minDay[1] === Infinity) minDay = ['-', 0];

const firstDay = activeDays ? dayEntries[0][0] : '-';
const lastDay = activeDays ? dayEntries[activeDays - 1][0] : '-';

const topBots = [...perBot.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);

// Most-reused codes: ranked by number of times posted across all messages.
// Only codes seen in this run's input have occurrence data.
const topReused = [...occurrences.entries()]
  .filter(([, n]) => n > 1)
  .sort((a, b) => b[1] - a[1])
  .slice(0, 10);

// ---------------------------------------------------------------------------
// Summary report
// ---------------------------------------------------------------------------
const L = 26; // label column width
const V = 23; // value column width

function line(l, m, r) {
  return l + '─'.repeat(L + 2) + m + '─'.repeat(V + 2) + r;
}
function row(label, value) {
  return `│ ${String(label).padEnd(L)} │ ${String(value).padStart(V)} │`;
}

console.log('');
console.log(line('┌', '┬', '┐'));
console.log(row('Metric', 'Value'));
console.log(line('├', '┼', '┤'));

console.log(row('Total unique codes', codesMap.size));
console.log(row('Existing (before run)', existingCount));
console.log(row('New codes added', added));

console.log(line('├', '┼', '┤'));
console.log(row('Bot codes', botTotal));
console.log(row('JS_ codes', jsTotal));
console.log(row('Emoji codes', emojiTotal));

console.log(line('├', '┼', '┤'));
console.log(row('Active days', activeDays));
console.log(row('Date range', `${firstDay} → ${lastDay}`));
console.log(row('Avg codes / day', avgPerDay.toFixed(1)));
console.log(row('Busiest day', `${maxDay[0]} (${maxDay[1]})`));
console.log(row('Quietest day', `${minDay[0]} (${minDay[1]})`));

if (topBots.length) {
  console.log(line('├', '┼', '┤'));
  console.log(`│ ${'Top bots'.padEnd(L)} │ ${'codes'.padStart(V)} │`);
  console.log(line('├', '┼', '┤'));
  for (const [name, count] of topBots) {
    console.log(row(name, count));
  }
}

if (topReused.length) {
  const truncate = (s) => {
    const chars = [...s]; // split by code point so emoji aren't cut mid-surrogate
    return chars.length > L ? chars.slice(0, L - 1).join('') + '…' : s;
  };
  console.log(line('├', '┼', '┤'));
  console.log(`│ ${'Most reused code'.padEnd(L)} │ ${'times posted'.padStart(V)} │`);
  console.log(line('├', '┼', '┤'));
  for (const [code, count] of topReused) {
    console.log(row(truncate(code), count));
  }
}

console.log(line('└', '┴', '┘'));
console.log(`\nWrote ${codesMap.size} unique codes to ${outputFile}`);
console.log(`Wrote code lists to ${outDir}/codes.txt (+ .bot/.js/.emoji)`);
