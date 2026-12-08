// NerdPerfect Printer — dev/compare.js
// Original author: Claude Opus 5.5, 2026-12-08
//
// Regression check for the extraction pipeline. Loads real pages in
// headless Chrome and runs extract.js on each one as committed at a base
// git ref (default HEAD) and as it stands in the working tree (the base
// runs twice, to tell a live page's own churn from a real change). It
// reports, per page, which mode each version chose (article / fallback)
// and what came out, and flags every page where they differ. Run it
// before a release: a fix for one site that silently breaks another
// shows up here.
//
// Not part of the extension (the Web Store zip lists its files
// explicitly). Plain Node; its one dependency, puppeteer-core, installs
// itself into a local cache outside this folder on first run.
//
// Differences from the real extension, so a result here is strong
// evidence, not proof:
//   - The scripts run in the page's main world, not an isolated world.
//   - Headless Chrome, a fixed viewport, no cookies or sign-ins: paywalls,
//     bot walls and consent banners look different from your own browser.
//   - Only extraction is compared; the popup's pagination isn't run
//     (use --pdf to render one page's printout and look at it).

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execSync } = require("child_process");
const { createRequire } = require("module");


// ---------------------------------------------------------------------------
// Tweakables
// ---------------------------------------------------------------------------

// The extension's own folder (this script lives in its dev/ subfolder).
const REPO_DIR = path.resolve(__dirname, "..");

// The list of test pages, one URL per line (# starts a comment).
const DEFAULT_PAGES_FILE = path.join(__dirname, "pages.txt");

// What the working tree is compared against.
const DEFAULT_BASE_REF = "HEAD";

// Where puppeteer-core gets installed: a rebuildable local cache, kept out
// of the extension folder (Chrome refuses to load an unpacked extension
// holding file names that start with "_", which node_modules is full of)
// and off Google Drive (thousands of small files).
const DEPS_DIR = path.join(process.env.LOCALAPPDATA || os.homedir(), "nerdperfect-dev", "deps");

// Scratch output: the base ref's checked-out files, and --pdf renders.
const OUTPUT_DIR = path.join(os.tmpdir(), "nerdperfect-dev");

// Chrome to drive (the first one that exists).
const CHROME_CANDIDATES = [
  process.env.NERDPERFECT_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
].filter(Boolean);

// Pages loaded at once. Network-bound, not CPU-bound: each tab is a full
// news-site load, and past ~8 they mostly wait on the network and eat RAM.
const DEFAULT_JOBS = Math.min(os.cpus().length, 8);

// How long a page may take to settle before we extract anyway.
const PAGE_LOAD_TIMEOUT_SECONDS = 45;

// A typical desktop window. Headless Chrome otherwise announces itself
// as "HeadlessChrome", which some sites answer with a bot wall.
const VIEWPORT = { width: 1400, height: 900 };
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

// The extension files the comparison needs, in injection order (as
// spExtractFromTab injects them), plus the print stylesheet for --pdf.
const INJECTED_FILES = ["shared.js", "vendor/readability.js"];
const EXTRACTOR_FILE = "extract.js";
const PRINT_CSS_FILE = "print.css";

// --pdf: paper and margins (match SP_MARGIN_IN in shared.js).
const PDF_PAPER_FORMAT = "letter";
const PDF_MARGIN = "0.75in";

// Text output wraps at the terminal's width; this when it can't be read.
const FALLBACK_TERMINAL_COLUMNS = 100;


// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

const HELP = `
NerdPerfect Printer extraction regression check.

Loads each test page in headless Chrome and runs the extractor from a base
git ref and from the working tree; reports each page's mode, text length,
retiled cards and images, and flags pages where the two differ.

Usage:
  node dev/compare.js [options] [URL ...]

Options:
  --base REF     git ref to compare against (default ${DEFAULT_BASE_REF}).
                 Before a release, use the last released commit.
  --pages FILE   list of test pages (default dev/pages.txt). URLs given on
                 the command line replace the list.
  --jobs N       pages loaded at once (default ${DEFAULT_JOBS}).
  --pdf URL      instead of comparing: render that page's printout from
                 both versions to PDF files and print their paths.
  -h, --help     this help.

Output, one line per page:
     = same result from both versions
  **   the versions differ: look at this page
  ~    differs, but the base gave two different results on its own two
       runs too (a live page changing under us): probably not your change
The summary is mode/characters/retiled cards/images; "A -> B" means base
gave A and the working tree B.
  !!   the page or the extractor failed

puppeteer-core installs itself into ${DEPS_DIR} on first run.
Scratch files go to ${OUTPUT_DIR}.
`;


// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// Print text for a person: wrapped between words at the terminal's width,
// continuation lines indented under the text they continue. Piped or
// redirected output stays unwrapped, whole lines for other programs.
function say(text, indent = 0) {
  // Not a terminal: whole lines.
  if (!process.stdout.isTTY) {
    console.log(text);
    return;
  }

  const width = process.stdout.columns || FALLBACK_TERMINAL_COLUMNS;
  const pad = " ".repeat(indent);

  // Greedy word wrap; a word longer than the line (a URL) overhangs.
  const lines = [];
  let line = "";

  for (const word of text.split(" ")) {
    const candidate = line ? line + " " + word : word;
    const limit = lines.length ? width - indent : width;

    if (line && candidate.length > limit) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  lines.push(line);

  // First line flush left, the rest indented.
  console.log(lines.map((l, i) => (i ? pad + l : l)).join("\n"));
}

// Print the help, then (if given) what was wrong, and exit.
function usage(problem) {
  console.log(HELP);

  if (problem) {
    console.log("Problem: " + problem);
    process.exit(2);
  }

  process.exit(0);
}

// Parse the command line into { base, pagesFile, jobs, pdfUrl, urls }.
function parseArgs(argv) {
  const opts = {
    base: DEFAULT_BASE_REF,
    pagesFile: DEFAULT_PAGES_FILE,
    jobs: DEFAULT_JOBS,
    pdfUrl: null,
    urls: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    // Options that take a value: make sure one follows.
    const value = () => {
      if (i + 1 >= argv.length) usage(`${arg} needs a value.`);
      return argv[++i];
    };

    if (arg === "-h" || arg === "--help") usage();
    else if (arg === "--base") opts.base = value();
    else if (arg === "--pages") opts.pagesFile = value();
    else if (arg === "--jobs") opts.jobs = Number(value());
    else if (arg === "--pdf") opts.pdfUrl = value();
    else if (arg.startsWith("-")) usage(`unknown option ${arg}.`);
    else opts.urls.push(arg);
  }

  if (!(opts.jobs >= 1)) usage("--jobs must be a number, 1 or more.");

  return opts;
}

// The test pages: command-line URLs, else the pages file.
function readPageList(opts) {
  if (opts.urls.length) return opts.urls;

  if (!fs.existsSync(opts.pagesFile)) usage(`no pages file at ${opts.pagesFile}.`);

  return fs
    .readFileSync(opts.pagesFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

// The first Chrome that exists on this machine.
function findChrome() {
  const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));

  if (!chrome) {
    usage("no Chrome found. Set NERDPERFECT_CHROME to chrome.exe's path.");
  }

  return chrome;
}

// puppeteer-core from the local cache, installed there on first use.
function loadPuppeteer() {
  const requireFromDeps = createRequire(path.join(DEPS_DIR, "package.json"));

  // Already installed?
  try {
    return requireFromDeps("puppeteer-core");
  } catch (e) {
    // Not yet: install below.
  }

  // Install it (puppeteer-core never downloads a browser; we drive the
  // installed Chrome).
  say(`Installing puppeteer-core into ${DEPS_DIR} (first run only)...`);

  fs.mkdirSync(DEPS_DIR, { recursive: true });

  if (!fs.existsSync(path.join(DEPS_DIR, "package.json"))) {
    fs.writeFileSync(path.join(DEPS_DIR, "package.json"), '{ "private": true }\n');
  }

  execSync("npm install --no-audit --no-fund puppeteer-core", {
    cwd: DEPS_DIR,
    stdio: "inherit",
  });

  return requireFromDeps("puppeteer-core");
}

// The base ref's copy of the extension files, written to a scratch
// folder; returns that folder.
function checkOutBase(ref) {
  const safeRef = ref.replace(/[^\w.-]/g, "_");
  const dir = path.join(OUTPUT_DIR, "base-" + safeRef);

  for (const file of [...INJECTED_FILES, EXTRACTOR_FILE, PRINT_CSS_FILE]) {
    // git show REF:path prints the file as committed at REF.
    let text;
    try {
      text = execSync(`git show "${ref}:${file}"`, {
        cwd: REPO_DIR,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      usage(`git can't show ${file} at ${ref}: ${String(e.stderr || e.message).trim()}`);
    }

    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }

  return dir;
}

// Start headless Chrome, at below-normal priority so the machine stays
// responsive while a dozen news sites load.
async function launchBrowser(puppeteer) {
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
  });

  try {
    os.setPriority(browser.process().pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch (e) {
    // Not fatal: just runs at normal priority.
  }

  return browser;
}

// Open a tab on `url`, configured like a desktop browser; extraction
// proceeds even if the page never quite finishes loading.
async function openPage(browser, url) {
  const page = await browser.newPage();

  await page.setUserAgent(USER_AGENT);
  await page.setBypassCSP(true);   // so our scripts may run on strict-CSP sites
  await page.setViewport(VIEWPORT);

  try {
    await page.goto(url, {
      waitUntil: "networkidle2",
      timeout: PAGE_LOAD_TIMEOUT_SECONDS * 1000,
    });
  } catch (e) {
    // A page that keeps polling never goes idle: extract what's there.
  }

  return page;
}

// Run one version's extractor (from `dir`) on an open page; returns the
// payload extract.js produced (null if it returned none).
async function extract(page, dir) {
  const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");

  // Same order as spExtractFromTab: the mode, the libraries, the extractor.
  await page.evaluate(`self.__smartPrintMode = "auto";`);

  for (const file of INJECTED_FILES) await page.evaluate(read(file));

  return page.evaluate(read(EXTRACTOR_FILE));
}

// What a payload amounts to, for comparing two versions: mode, text
// length, retiled cards, images, and a hash of the exact markup.
async function summarize(page, payload) {
  if (!payload) return { text: "null", hash: "null" };

  const counts = await page.evaluate((html) => {
    const holder = document.createElement("template");
    holder.innerHTML = html;

    return {
      chars: holder.content.textContent.replace(/\s+/g, " ").trim().length,
      cards: holder.content.querySelectorAll("[data-sp-card]").length,
      imgs: holder.content.querySelectorAll("img").length,
    };
  }, payload.html);

  return {
    text: `${payload.mode}/${counts.chars}ch/${counts.cards}cards/${counts.imgs}img`,
    hash: crypto.createHash("md5").update(payload.html).digest("hex"),
  };
}


// ---------------------------------------------------------------------------
// Compare: every page, base vs working tree
// ---------------------------------------------------------------------------

// One page: base, working tree, base again (to tell our change from a
// live page changing under us). Returns { flag, line }.
async function comparePage(browser, url, baseDir) {
  let page = null;

  try {
    page = await openPage(browser, url);

    const base = await summarize(page, await extract(page, baseDir));
    const work = await summarize(page, await extract(page, REPO_DIR));
    const baseAgain = await summarize(page, await extract(page, baseDir));

    // Classify: same, changed, or changed on a page that churns anyway.
    // A different summary (mode, text, cards, images) is a real change
    // whenever the base's own two runs agree on it — big pages churn
    // image URLs between any two runs, so their markup hash alone can't
    // be trusted. Same summary but different markup: real only if the
    // base reproduced its markup exactly.
    let flag = "  =";

    if (base.hash !== work.hash) {
      const baseStable =
        base.text !== work.text
          ? base.text === baseAgain.text
          : base.hash === baseAgain.hash;

      flag = baseStable ? " **" : "  ~";
    }

    const detail = base.text === work.text ? base.text : `${base.text} -> ${work.text}`;

    return { flag, line: `${flag} ${detail}  ${url}` };
  } catch (e) {
    return { flag: " !!", line: ` !! ${String(e.message).split("\n")[0]}  ${url}` };
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

async function runCompare(opts) {
  const urls = readPageList(opts);

  // Fetch the base version and start Chrome.
  const baseDir = checkOutBase(opts.base);
  const puppeteer = loadPuppeteer();
  const browser = await launchBrowser(puppeteer);

  say(`Comparing working tree against ${opts.base} on ${urls.length} pages, ${opts.jobs} at a time...`);

  // Work through the list with a fixed number of tabs.
  const queue = urls.slice();
  const results = [];

  const worker = async () => {
    while (queue.length) {
      const result = await comparePage(browser, queue.shift(), baseDir);

      results.push(result);
      say(result.line, 4);
    }
  };

  await Promise.all(Array.from({ length: opts.jobs }, worker));
  await browser.close();

  // Totals.
  const count = (flag) => results.filter((r) => r.flag === flag).length;

  say("");
  say(
    `${urls.length} pages: ${count("  =")} same, ${count(" **")} changed, ` +
    `${count("  ~")} changed on a churning page, ${count(" !!")} failed.`
  );
}


// ---------------------------------------------------------------------------
// --pdf: one page's printout from both versions
// ---------------------------------------------------------------------------

// Render a payload the way the popup does (title, byline, content and
// footer through print.css, default settings) and print it to PDF.
async function renderPdf(browser, dir, payload, outFile) {
  const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");

  const page = await browser.newPage();

  // A blank document holding the print stylesheet and the helpers.
  await page.setContent(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${read(PRINT_CSS_FILE)}</style></head><body></body></html>`
  );
  await page.evaluate(read("shared.js"));

  // The printout body, with the default font and paper settings applied.
  await page.evaluate((p) => {
    spApplyPrintVars(document, SP_DEFAULT_SETTINGS, p.siteFont);
    document.body.innerHTML = spBuildBodyHtml(p, spComposeContentHtml(p, SP_DEFAULT_SETTINGS));
  }, payload);

  // Let the images arrive, then print.
  await page.waitForNetworkIdle({ timeout: PAGE_LOAD_TIMEOUT_SECONDS * 1000 }).catch(() => {});
  await page.emulateMediaType("print");

  await page.pdf({
    path: outFile,
    format: PDF_PAPER_FORMAT,
    margin: { top: PDF_MARGIN, bottom: PDF_MARGIN, left: PDF_MARGIN, right: PDF_MARGIN },
  });

  await page.close();
}

async function runPdf(opts) {
  // Fetch the base version and start Chrome.
  const baseDir = checkOutBase(opts.base);
  const puppeteer = loadPuppeteer();
  const browser = await launchBrowser(puppeteer);

  // Extract with both versions from one load of the page.
  const page = await openPage(browser, opts.pdfUrl);
  const versions = [
    ["base", baseDir, await extract(page, baseDir)],
    ["work", REPO_DIR, await extract(page, REPO_DIR)],
  ];
  await page.close();

  // Render each one.
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  for (const [name, dir, payload] of versions) {
    if (!payload) {
      say(`${name}: the extractor returned nothing.`);
      continue;
    }

    const outFile = path.join(OUTPUT_DIR, `printout-${name}.pdf`);
    await renderPdf(browser, dir, payload, outFile);

    say(`${name} (${payload.mode}): ${outFile}`, 4);
  }

  await browser.close();
}


// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const opts = parseArgs(process.argv.slice(2));

(opts.pdfUrl ? runPdf(opts) : runCompare(opts)).catch((e) => {
  console.error(e);
  process.exit(1);
});
