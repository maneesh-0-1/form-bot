const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateUniqueSurveyResponses, generateWithOnlineAI, synthesizeDynamicText, generateRealisticEmail } = require('./ai_response_generator');

const FORM_URL = process.env.FORM_URL || 'https://form.typeform.com/to/zx9C41uZ';

function getFlagValue(args, flagName) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flagName && args[i + 1] && !args[i + 1].startsWith('--')) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flagName}=`)) {
      return args[i].split('=').slice(1).join('=');
    }
  }
  return undefined;
}

function parsePositiveInt(val, fallback) {
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(val, fallback) {
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseConfig() {
  const args = process.argv.slice(2);

  // Worker identity: read from env vars first, with fallback support for CLI flags
  const rawWorkerId = (process.env.WORKER_ID && process.env.WORKER_ID.trim()) || getFlagValue(args, '--worker');
  const rawTotalWorkers = (process.env.TOTAL_WORKERS && process.env.TOTAL_WORKERS.trim()) || getFlagValue(args, '--total-workers');
  const workerId = parsePositiveInt(rawWorkerId, 1);
  const totalWorkers = parsePositiveInt(rawTotalWorkers, 1);

  const rawCount = getFlagValue(args, '--count') ||
    (process.env.SUBMISSION_COUNT && process.env.SUBMISSION_COUNT.trim()) ||
    (process.env.COUNT && process.env.COUNT.trim());
  const targetCount = parsePositiveInt(rawCount, 30);

  const forceHeadless = process.env.HEADLESS === 'true' || process.env.CI === 'true';
  const isHeaded = !forceHeadless && (args.includes('--headed') || process.env.HEADED === 'true');
  const isDebug = args.includes('--debug') || process.env.PWDEBUG === '1';
  const keepOpen = args.includes('--keep-open') && !forceHeadless;
  const noSubmit = args.includes('--no-submit') || args.includes('--dry-run');
  const autoSubmit = !noSubmit;
  const resume = args.includes('--resume') || process.env.RESUME === 'true';

  const recycleEvery = parsePositiveInt(
    getFlagValue(args, '--recycle-every') || process.env.BROWSER_RECYCLE_EVERY,
    30
  );
  const minDelayMs = parseNonNegativeInt(
    getFlagValue(args, '--min-delay') || process.env.MIN_DELAY_MS,
    2000
  );
  const maxDelayMs = Math.max(
    minDelayMs,
    parseNonNegativeInt(getFlagValue(args, '--max-delay') || process.env.MAX_DELAY_MS, 6000)
  );
  const initialJitterMaxMs = parseNonNegativeInt(
    getFlagValue(args, '--initial-jitter') || process.env.INITIAL_JITTER_MS,
    totalWorkers > 1 ? 5000 : 0
  );
  const maxRuntimeMinutes = parseNonNegativeInt(
    getFlagValue(args, '--max-runtime-minutes') || process.env.MAX_RUNTIME_MINUTES,
    process.env.CI === 'true' ? 340 : 0
  );

  const persistenceWebhookUrl = (process.env.PERSISTENCE_WEBHOOK_URL || '').trim();
  const persistenceApiKey = (process.env.PERSISTENCE_API_KEY || '').trim();

  return {
    workerId,
    totalWorkers,
    targetCount,
    isHeaded,
    headless: !isHeaded,
    isDebug,
    keepOpen,
    autoSubmit,
    resume,
    recycleEvery,
    minDelayMs,
    maxDelayMs,
    initialJitterMaxMs,
    maxRuntimeMinutes,
    persistenceWebhookUrl,
    persistenceApiKey
  };
}

const config = parseConfig();
const WORKER_TAG = `[W${config.workerId}/${config.totalWorkers}]`;
const LOG_FILE = path.join(__dirname, `automation_debug_w${config.workerId}.log`);
const SCREENSHOTS_DIR = path.join(__dirname, 'debug_screenshots', `worker_${config.workerId}`);
const WORKER_STATE_DIR = path.join(__dirname, 'worker_state', `worker_${config.workerId}`);
const CHECKPOINT_FILE = path.join(WORKER_STATE_DIR, 'checkpoint.json');
const RESULTS_FILE = path.join(WORKER_STATE_DIR, 'results.jsonl');
const WORKER_TMP_DIR = path.join(os.tmpdir(), `form-bot-w${config.workerId}-${process.pid}`);

for (const dir of [SCREENSHOTS_DIR, WORKER_STATE_DIR, WORKER_TMP_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

fs.writeFileSync(
  LOG_FILE,
  `=== ADAPTIVE DYNAMIC AUTONOMOUS TYPEFORM RUNNER ${WORKER_TAG} ===\nStarted: ${new Date().toISOString()}\n\n`
);

function log(msg) {
  const timestamp = new Date().toTimeString().split(' ')[0];
  const formatted = `[${timestamp}] ${WORKER_TAG} ${msg}`;
  try {
    fs.appendFileSync(LOG_FILE, formatted + '\n');
  } catch (e) {
    // Avoid crashing worker if log append fails transiently
  }
  console.log(formatted);
}

const runtimeState = {
  isShuttingDown: false,
  shutdownSignal: null,
  sleepResolvers: new Set(),
  startedAtMs: Date.now()
};

function randomBetween(minMs, maxMs) {
  if (maxMs <= minMs) return minMs;
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

function sleepInterruptible(ms) {
  if (ms <= 0 || runtimeState.isShuttingDown) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      runtimeState.sleepResolvers.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    runtimeState.sleepResolvers.add(done);
  });
}

function wakeAllSleeps() {
  for (const resolver of Array.from(runtimeState.sleepResolvers)) {
    resolver();
  }
}

function isTransientError(err) {
  if (!err) return false;
  const msg = `${err.name || ''} ${err.message || ''}`.toLowerCase();
  return /timeout|timed out|net::err|econnreset|econnrefused|etimedout|eai_again|enotfound|http 429|http 5\d\d|target closed|execution context was destroyed|frame was detached|navigation failed|browser has been closed/.test(msg);
}

async function withRetry(label, fn, { maxRetries = 3, baseDelayMs = 1500, maxDelayMs = 20000, retryAllErrors = false } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    if (runtimeState.isShuttingDown) {
      const abortErr = new Error(`Aborted "${label}" due to shutdown (${runtimeState.shutdownSignal})`);
      abortErr.isShutdownAbort = true;
      throw abortErr;
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (err.isShutdownAbort || runtimeState.isShuttingDown) throw err;
      const shouldRetry = attempt <= maxRetries && (retryAllErrors || isTransientError(err));
      if (!shouldRetry) throw err;

      const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      const jitter = Math.floor(Math.random() * 1000);
      const waitMs = expDelay + jitter;
      log(`⏳ [${label}] Transient error (${err.message}). Retry ${attempt}/${maxRetries} in ${waitMs}ms...`);
      await sleepInterruptible(waitMs);
    }
  }
  throw lastError;
}

// ============================================================================
// CONTINUOUS PERSISTENCE & EXTERNAL HOOKS (GitHub Actions / Ephemeral Runners)
// ============================================================================
// NOTE: GitHub Actions runners are ephemeral — local files in worker_state/ are
// wiped when the job ends unless uploaded as artifacts or forwarded externally.
// To persist progress permanently across parallel runners:
//   1. Built-in webhook: Set PERSISTENCE_WEBHOOK_URL (and optional PERSISTENCE_API_KEY)
//      to stream each completion record & checkpoint to your API, Supabase Edge Function,
//      Google Apps Script / Sheets webhook, or Airtable endpoint in real time.
//   2. Custom DB/Queue hook: Replace or extend persistResultExternally(),
//      saveCheckpointExternally(), and fetchNextQueueItem() below with your
//      PostgreSQL / Supabase / Redis / Google Sheets SDK calls.
// ============================================================================

async function fetchNextQueueItem(workerId, totalWorkers, localIndex) {
  // HOOK: Replace with an external distributed queue/DB claim (e.g., PostgreSQL
  // `UPDATE survey_queue ... FOR UPDATE SKIP LOCKED`, Redis `LPOP`, or HTTP API)
  // if workers consume pre-generated inputs instead of generating dynamic personas.
  const globalIndex = workerId + (localIndex - 1) * totalWorkers;
  return { localIndex, globalIndex };
}

function writeCheckpointLocal(checkpointData) {
  try {
    const tmpFile = `${CHECKPOINT_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(checkpointData, null, 2));
    fs.renameSync(tmpFile, CHECKPOINT_FILE);
  } catch (err) {
    log(`⚠️ Failed to write local checkpoint: ${err.message}`);
  }
}

function readCheckpointLocal() {
  try {
    if (fs.existsSync(CHECKPOINT_FILE)) {
      return JSON.parse(fs.readFileSync(CHECKPOINT_FILE, 'utf8'));
    }
  } catch (err) {
    log(`⚠️ Could not read existing checkpoint (${CHECKPOINT_FILE}): ${err.message}`);
  }
  return null;
}

function appendResultLocal(record) {
  try {
    fs.appendFileSync(RESULTS_FILE, JSON.stringify(record) + '\n');
  } catch (err) {
    log(`⚠️ Failed to append local result record: ${err.message}`);
  }
}

async function postPersistencePayload(eventType, payload) {
  if (!config.persistenceWebhookUrl) {
    return;
  }
  const headers = { 'Content-Type': 'application/json' };
  if (config.persistenceApiKey) {
    headers['Authorization'] = `Bearer ${config.persistenceApiKey}`;
  }

  await withRetry(`External ${eventType}`, async () => {
    const res = await fetch(config.persistenceWebhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        eventType,
        workerId: config.workerId,
        totalWorkers: config.totalWorkers,
        sentAt: new Date().toISOString(),
        payload
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
  }, { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 10000, retryAllErrors: true });
}

async function persistResultImmediately(record, checkpointData) {
  appendResultLocal(record);
  writeCheckpointLocal(checkpointData);

  if (config.persistenceWebhookUrl) {
    try {
      await postPersistencePayload('item_completed', { record, checkpoint: checkpointData });
    } catch (err) {
      log(`⚠️ External persistence webhook failed after retries (local checkpoint preserved): ${err.message}`);
    }
  }
}

async function saveCheckpointExternally(checkpointData) {
  writeCheckpointLocal(checkpointData);
  if (config.persistenceWebhookUrl) {
    try {
      await postPersistencePayload('worker_checkpoint', { checkpoint: checkpointData });
    } catch (err) {
      log(`⚠️ External checkpoint sync failed: ${err.message}`);
    }
  }
}

// ============================================================================
// CLEAN BROWSER LIFECYCLE MANAGER (Prevents Multi-Hour Memory Bloat)
// ============================================================================

function createBrowserManager({ headless, slowMo, devtools, recycleEvery, workerTempDir }) {
  let browser = null;
  let activeContext = null;
  let activePage = null;
  let iterationsSinceLaunch = 0;

  async function closeBrowserSafely(reason = 'cleanup') {
    if (!browser) return;
    const targetBrowser = browser;
    browser = null;
    iterationsSinceLaunch = 0;

    log(`🧹 Closing Chromium browser (${reason})...`);
    try {
      const proc = typeof targetBrowser.process === 'function' ? targetBrowser.process() : null;
      await Promise.race([
        targetBrowser.close(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Browser close timed out after 5s')), 5000))
      ]);
      if (proc && !proc.killed) {
        // Ensure child process has exited cleanly
        proc.kill('SIGTERM');
      }
    } catch (err) {
      log(`⚠️ Graceful browser close warning: ${err.message}`);
      try {
        const proc = typeof targetBrowser.process === 'function' ? targetBrowser.process() : null;
        if (proc && !proc.killed) proc.kill('SIGKILL');
      } catch (_) {}
    }
  }

  async function ensureBrowser() {
    if (browser && browser.isConnected() && iterationsSinceLaunch < recycleEvery) {
      return browser;
    }

    if (browser) {
      const reason = !browser.isConnected()
        ? 'disconnected'
        : `periodic memory recycle after ${iterationsSinceLaunch} iterations`;
      await closeBrowserSafely(reason);
    }

    const launchArgs = ['--disable-dev-shm-usage'];
    if (headless || process.platform === 'linux' || process.env.CI === 'true') {
      launchArgs.push('--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu');
    }

    log(`🚀 Launching Chromium (Headless=${headless}, SlowMo=${slowMo}ms, RecycleEvery=${recycleEvery})...`);
    browser = await chromium.launch({
      headless,
      slowMo,
      devtools,
      args: launchArgs,
      downloadsPath: workerTempDir
    });
    iterationsSinceLaunch = 0;
    return browser;
  }

  async function createIterationSession() {
    const activeBrowser = await ensureBrowser();
    const context = await activeBrowser.newContext({
      viewport: { width: 1280, height: 850 }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    activeContext = context;
    activePage = page;
    return { browser: activeBrowser, context, page };
  }

  async function closeIterationSession(page, context, { keepOpen = false, hadFatalError = false } = {}) {
    if (keepOpen && !runtimeState.isShuttingDown) {
      return;
    }

    if (page) {
      await Promise.race([
        page.close().catch(() => {}),
        new Promise(r => setTimeout(r, 3000))
      ]);
    }
    if (context) {
      await Promise.race([
        context.close().catch(() => {}),
        new Promise(r => setTimeout(r, 3000))
      ]);
    }

    if (activePage === page) activePage = null;
    if (activeContext === context) activeContext = null;

    iterationsSinceLaunch++;

    if (hadFatalError || !browser || !browser.isConnected()) {
      await closeBrowserSafely(hadFatalError ? 'page/context error recovery' : 'browser disconnected');
    } else if (iterationsSinceLaunch >= recycleEvery) {
      await closeBrowserSafely(`reached ${iterationsSinceLaunch}/${recycleEvery} iteration recycle threshold`);
    }
  }

  async function closeAllOnShutdown() {
    await closeIterationSession(activePage, activeContext, { keepOpen: false, hadFatalError: false });
    await closeBrowserSafely('shutdown signal');
  }

  return {
    ensureBrowser,
    createIterationSession,
    closeIterationSession,
    closeBrowserSafely,
    closeAllOnShutdown
  };
}

async function getActiveBlock(page) {
  return await page.evaluate(() => {
    const clean = str => (str || '').replace(/\s+/g, ' ').trim();

    // Priority 1: Typeform's active focused block
    const focused = document.querySelector('[data-qa-focused="true"]') ||
                    document.querySelector('[data-qa-block="true"][data-qa-focused="true"]');
    if (focused) {
      const counterEl = focused.querySelector('[data-qa="question-header-counter"], [data-qa*="counter"]');
      const counter = counterEl ? clean(counterEl.innerText) : '';
      const titleEl = focused.querySelector('[data-qa*="block-title"], legend, h1, h2, h3, [role="heading"]');
      const title = titleEl ? clean(titleEl.innerText) : '';
      return {
        type: 'question',
        counter: counter,
        title: counter ? `Q${counter}: ${title}` : title,
        rawTitle: title,
        text: clean(focused.innerText).slice(0, 300)
      };
    }

    // Priority 2: Fallback to geometry distance sorting
    const counters = Array.from(document.querySelectorAll('[data-qa="question-header-counter"], [data-qa*="counter"]'))
      .map(el => {
        const rect = el.getBoundingClientRect();
        const blockEl = el.closest('[data-qa*="blocktype"], section, form, div[data-block-type], div[data-qa-block="true"]') || el.parentElement.parentElement;
        const bStyle = window.getComputedStyle(blockEl || el);
        const opacity = parseFloat(bStyle.opacity || '1');
        return { el, blockEl, top: rect.top, dist: Math.abs(rect.top - window.innerHeight * 0.35), text: clean(el.innerText), opacity };
      })
      .filter(c => c.top >= -50 && c.top < window.innerHeight && c.text && c.opacity > 0.5);

    if (counters.length > 0) {
      counters.sort((a, b) => a.dist - b.dist);
      const activeCounter = counters[0];
      const blockEl = activeCounter.blockEl;
      const titleEl = blockEl.querySelector('[data-qa*="block-title"], legend, h1, h2, h3');
      return {
        type: 'question',
        counter: activeCounter.text,
        title: `Q${activeCounter.text}: ${titleEl ? clean(titleEl.innerText) : ''}`,
        rawTitle: titleEl ? clean(titleEl.innerText) : '',
        text: clean(blockEl.innerText).slice(0, 300)
      };
    }

    const statements = Array.from(document.querySelectorAll('[data-qa*="statement"], [data-qa*="blocktype-statement"], [data-qa*="block-title"]'))
      .map(el => {
        const rect = el.getBoundingClientRect();
        const blockEl = el.closest('[data-qa*="blocktype"], section, form, div[data-block-type], div[data-qa-block="true"]') || el.parentElement.parentElement;
        const bStyle = window.getComputedStyle(blockEl || el);
        const opacity = parseFloat(bStyle.opacity || '1');
        return { el, blockEl, top: rect.top, dist: Math.abs(rect.top - window.innerHeight * 0.35), text: clean(el.innerText), opacity };
      })
      .filter(c => c.top >= -50 && c.top < window.innerHeight && c.text && c.opacity > 0.5);

    if (statements.length > 0) {
      statements.sort((a, b) => a.dist - b.dist);
      return {
        type: 'statement',
        counter: 'BREAK',
        title: statements[0].text.slice(0, 80),
        rawTitle: statements[0].text,
        text: statements[0].text
      };
    }

    return { type: 'fallback', counter: 'none', title: clean(document.body.innerText).slice(0, 60), rawTitle: '', text: '' };
  });
}

async function waitForActiveBlockToChange(page, oldTitle, maxWaitMs = 3500) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await page.waitForTimeout(100);
    const cur = await getActiveBlock(page);
    if (cur.title && cur.title !== oldTitle) {
      return cur;
    }
  }
  return await getActiveBlock(page);
}

async function dismissAnyOpenDropdown(page, reason = '') {
  try {
    const hasDropdown = await page.evaluate(() => {
      const poppers = Array.from(document.querySelectorAll(
        '[data-radix-popper-content-wrapper], [role="listbox"], [data-qa*="dropdown-list"], [data-qa*="combobox-options"], [data-state="open"][role="dialog"]'
      )).filter(p => {
        const r = p.getBoundingClientRect();
        return r.width > 20 && r.height > 20 && r.top < window.innerHeight && r.bottom > 0;
      });
      return poppers.length > 0;
    });

    if (hasDropdown) {
      log(`    🧹 Detected open/lingering dropdown (${reason}). Dismissing via empty space click & Escape...`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      // Click safe top-left margin of the page body (empty non-interactive space in Typeform)
      await page.mouse.click(60, 60);
      await page.waitForTimeout(200);

      // Secondary check: if still present, click background edge
      const stillOpen = await page.evaluate(() => {
        const poppers = Array.from(document.querySelectorAll('[data-radix-popper-content-wrapper], [role="listbox"]'))
          .filter(p => p.getBoundingClientRect().height > 20);
        return poppers.length > 0;
      });
      if (stillOpen) {
        await page.mouse.click(20, 200);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(150);
      }
      return true;
    }
  } catch (e) {
    // Non-fatal safety catch
  }
  return false;
}

async function clickEmptySpaceAndClearDropdown(page, contextMsg = '') {
  try {
    const hasDropdown = await page.evaluate(() => {
      const poppers = Array.from(document.querySelectorAll(
        '[data-radix-popper-content-wrapper], [role="listbox"], [data-qa*="dropdown-list"], [data-qa*="combobox-options"], [data-state="open"][role="dialog"]'
      )).filter(p => {
        const r = p.getBoundingClientRect();
        return r.width > 20 && r.height > 20 && r.top < window.innerHeight && r.bottom > 0;
      });
      return poppers.length > 0;
    });

    if (hasDropdown) {
      log(`    🛡️ [BACKUP] Dismissing lingering dropdown (${contextMsg})...`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      await page.mouse.click(60, 60);
      await page.waitForTimeout(150);
      await dismissAnyOpenDropdown(page, 'forced backup clearance');
    } else {
      await page.keyboard.press('Escape');
    }
  } catch (e) {
    // Non-fatal
  }
}

async function fillSingleForm(runIndex, totalRuns, options = {}) {
  const {
    isHeaded = false,
    autoSubmit = true,
    keepOpen = false,
    browserManager,
    globalIndex = runIndex
  } = options;

  // Step 1: Generate Unique Persona and Dynamic AI Answers
  const dynamicProfile = await generateUniqueSurveyResponses({ logFn: log });
  const { persona, answers } = dynamicProfile;

  log(`\n----------------------------------------------------------------`);
  log(`👤 [Submission ${runIndex}/${totalRuns} | Global #${globalIndex}] Persona: [${persona.role}] from ${persona.country} (${persona.age}, ${persona.gender})`);
  log(`💡 Persona Focus: ${persona.focus}`);
  log(`----------------------------------------------------------------\n`);

  // Step 2: Knowledge-driven Adaptive Question Rules
  const items = [
    // --- Section 1: Demographics ---
    { match: /consent to participate/i, type: 'radio', target: 'Yes, I consent', isConsent: true },
    { match: /agree to be contacted/i, type: 'radio', target: answers.contact },
    { match: /please write your email|email address|enter your email|your email/i, type: 'email', target: answers.email },
    { match: /what is your age/i, type: 'radio', target: answers.age },
    { match: /what is your gender/i, type: 'radio', target: answers.gender },
    { match: /where are you from/i, type: 'dropdown', target: 'Nepal', isCountry: true },
    { match: /where do you currently live/i, type: 'dropdown', target: 'Nepal', isCountry: true },
    { match: /employment status/i, type: 'radio', target: answers.employment },
    { match: /highest level of education/i, type: 'radio', target: answers.education },
    { match: /field of study/i, type: 'radio', target: answers.fieldOfStudy },
    { match: /member of a youth organization/i, type: 'radio', target: answers.youthOrg },
    { match: /type of community/i, type: 'radio', target: answers.community },
    { match: /lived, studied, or worked in a country other than/i, type: 'radio', target: answers.livedAbroad },

    // Section 2: Future of Work
    { match: /^(Q\d+:\s*)?Future of Work\s*$/i, type: 'break', target: 'Continue' },
    { match: /how prepared do you feel for the current job market/i, type: 'rating', target: answers.jobPrepRating },
    { match: /formal education equip you/i, type: 'rating', target: answers.formalEdEquipRating },
    { match: /rank the following three options based on where you acquired/i, type: 'ranking', target: answers.skillsAcquisitionRank },
    { match: /human-centric skills do you believe ai cannot replace/i, type: 'multiselect', target: answers.humanCentricSkills },
    { match: /how frequently do you productively use artificial intelligence/i, type: 'radio', target: answers.aiUsage },
    { match: /how concerned are you about ai replacing your job/i, type: 'rating', target: answers.aiConcernRating },
    { match: /traditional employment/i, type: 'rating', target: answers.traditionalEmploymentRating },
    { match: /alternative source of income, side hustle/i, type: 'radio', target: answers.sideHustle },
    { match: /primary financial concern for the next 2 years/i, type: 'dropdown', target: 'RANDOM' },
    { match: /structured real-world project, community initiative/i, type: 'radio', target: answers.realWorldProject },
    { match: /how much did that experience contribute to your professional/i, type: 'rating', target: answers.jobPrepRating || "4" },
    { match: /biggest barrier to gaining the skills/i, type: 'multiselect', target: answers.skillsBarrier },
    { match: /how important is it that your career has positive social/i, type: 'rating', target: answers.careerImpactRating },
    { match: /most urgent action you demand from companies and universities/i, type: 'text', target: answers.demandCompaniesText },

    // Section 3: Leadership & Youth Voice
    { match: /^(Q\d+:\s*)?(Youth Leadership|Leadership & Youth Voice)\s*$/i, type: 'break', target: 'Continue' },
    { match: /rank the following factors from 1 to 4 based on what defines a true leader/i, type: 'ranking', target: answers.leadershipFactorsRank },
    { match: /how many times have you self-initiated or led a community project/i, type: 'radio', target: answers.initiatedProjects },
    { match: /primary barrier preventing you from taking on a formal or informal leadership/i, type: 'dropdown', target: 'RANDOM' },
    { match: /young people today have genuine influence over decisions/i, type: 'rating', target: answers.youthInfluenceRating },
    { match: /which.*leadership competencies do you most need to develop/i, type: 'multiselect', target: answers.leadershipCompetencies },
    { match: /how supported do you feel by.*organizations around you/i, type: 'rating', target: answers.communitySupportRating },
    { match: /making decisions about real projects/i, type: 'rating', target: answers.decisionMakingRating },
    { match: /how comfortable and ready do you feel to.*claim and exercise a seat/i, type: 'rating', target: answers.leadershipReadinessRating },
    { match: /rate your level of trust in the following figures/i, type: 'ranking', target: answers.trustInFigures },
    { match: /who has the strongest ability to positively influence society/i, type: 'ranking', target: answers.societyInfluenceRank },
    { match: /which action should they prioritize first/i, type: 'text', target: answers.priorityActionText },

    // Section 4 & 5: Mental Health
    { match: /^(Q\d+:\s*)?Mental Health\s*$/i, type: 'break', target: 'Continue' },
    { match: /overall, how would you rate your mental health/i, type: 'rating', target: answers.mentalHealthRating },
    { match: /mental health challenges or burnout limited your ability/i, type: 'rating', target: answers.burnoutRating },
    { match: /how comfortable would you feel disclosing and openly discussing/i, type: 'rating', target: answers.disclosingComfortRating },
    { match: /what are the top source of stress in your life/i, type: 'multiselect', target: answers.stressSources },
    { match: /organizations i belong to take mental health seriously/i, type: 'rating', target: answers.institutionMentalHealthRating },
    { match: /what concrete, accessible mental health resources does your educational/i, type: 'multiselect', target: answers.mentalHealthResources },
    { match: /when you feel overwhelmed or experience an emotional crisis/i, type: 'multiselect', target: answers.emotionalCrisisHelp },
    { match: /how much does uncertainty about the future.*impact your mental/i, type: 'rating', target: answers.futureUncertaintyImpact || answers.futureUncertaintyRating },
    { match: /young people today need more emotional resilience tools/i, type: 'rating', target: answers.resilienceToolsRating },
    { match: /rate how your university, school, or workplace currently performs regarding the following two aspects/i, type: 'matrix', target: answers.matrixPerformance || '3, 3' },
    { match: /artificial intelligence will create more opportunities than it eliminates/i, type: 'radio', target: answers.aiOpportunitiesOutlook },

    // Section 6: Global Engagement & Outlook
    { match: /biggest barrier preventing you from engaging more in global networks/i, type: 'radio', target: answers.globalEngageObstacle },
    { match: /^(Q\d+:\s*)?Global (Networks|Engagement)\s*$/i, type: 'break', target: 'Continue' },
    { match: /connection to international youth networks.*how many tangible opportunities/i, type: 'radio', target: answers.globalTangibleOpps },
    { match: /frequently do you participate in global-reaching actions/i, type: 'radio', target: answers.globalActionsFreq },
    { match: /knowledgeable do you consider yourself regarding.*multilateral organizations/i, type: 'rating', target: answers.multilateralKnowledgeRating },
    { match: /individual actions.*can influence global events/i, type: 'rating', target: answers.individualActionInfluenceRating },
    { match: /expect from international institutions and world leaders.*responding to current global conflicts/i, type: 'radio', target: answers.conflictResponseExpectation },
    { match: /how important is it that an organization you belong to has a global presence/i, type: 'rating', target: answers.orgGlobalPresenceRating },
    { match: /faced with current global context in this year 2026.*primary demand/i, type: 'text', target: answers.demandCompaniesText2026 },
    { match: /if you could change ONE thing about the way your generation is perceived/i, type: 'text', target: answers.youthVisionText },
    { match: /what do you believe is the single most urgent challenge young people face globally in 2026/i, type: 'text', target: answers.urgentChallengeText, isFinal: true }
  ];

  let context = null;
  let page = null;
  let hadFatalError = false;

  try {
    const session = await browserManager.createIterationSession();
    context = session.context;
    page = session.page;

    await withRetry('Navigate to Typeform', async () => {
      log(`Navigating to Typeform (Submission ${runIndex}/${totalRuns})...`);
      const response = await page.goto(FORM_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (response && (response.status() === 429 || response.status() >= 500)) {
        throw new Error(`HTTP ${response.status()} received loading Typeform`);
      }
      await page.waitForTimeout(2000);
    }, { maxRetries: 3, baseDelayMs: 2000, maxDelayMs: 20000 });

    const startBtn = page.getByRole('button', { name: /start|press enter/i }).first();
    if (await startBtn.isVisible({ timeout: 4000 })) {
      log('Detected Welcome Screen. Clicking Start button...');
      await startBtn.click({ force: true });
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1200);
    }

    let completedSteps = 0;
    let safetyHalt = false;

    async function executeQuestionAction(activeItem, blockInfo) {
      if (activeItem.type === 'break') {
        await page.evaluate(() => {
          const focused = document.querySelector('[data-qa-focused="true"]') ||
                          document.querySelector('[data-qa-block="true"][data-qa-focused="true"]') || document.body;
          const btn = Array.from(focused.querySelectorAll('button')).find(b => {
            const t = (b.innerText || '').trim().toLowerCase();
            return t.includes('continue') || (b.getAttribute('data-qa') || '').includes('ok-button');
          }) || focused.querySelector('button');
          if (btn) btn.click();
        });
        await page.waitForTimeout(300);
        await page.keyboard.press('Enter');
      } else if (activeItem.type === 'dropdown') {
        const isCountry = Boolean(activeItem.isCountry) || /where are you from|where do you currently live/i.test(blockInfo.rawTitle || blockInfo.text);
        const searchVal = isCountry ? 'Nepal' : '';
        log(`    🔽 Dropdown question: isCountry=${isCountry}, searchVal="${searchVal}"`);

        await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]') || document.body;
          const trig = f.querySelector('button[data-qa*="combobox-trigger"], [role="combobox"]') || f.querySelector('button');
          if (trig) trig.click();
        });

        await page.waitForTimeout(400);
        if (searchVal) {
          await page.keyboard.type(searchVal, { delay: 25 });
          await page.waitForTimeout(400);
        }

        const optionClicked = await page.evaluate((isCountryTarget) => {
          const options = Array.from(document.querySelectorAll('[role="option"], [data-radix-popper-content-wrapper] li, li[data-value], [data-qa*="combobox-item"]'))
            .filter(o => o.getBoundingClientRect().height > 10);
          let match = null;
          if (isCountryTarget) {
            match = options.find(o => (o.innerText || '').toLowerCase().includes('nepal'));
          }
          if (!match && options.length > 0) {
            const randIdx = Math.floor(Math.random() * options.length);
            match = options[randIdx];
          }
          if (match) {
            match.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
            match.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            match.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
            match.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
            match.click();
            return match.innerText.trim();
          }
          return 'none';
        }, isCountry);

        log(`    Dropdown option clicked: "${optionClicked}"`);
        await page.waitForTimeout(300);

        await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]') || document.body;
          const ok = f.querySelector('button[data-qa*="ok-button"], button[data-qa*="partial-submission-button"]') ||
                     Array.from(f.querySelectorAll('button')).find(b => (b.innerText || '').toLowerCase().includes('ok'));
          if (ok) ok.click();
        });
        await page.waitForTimeout(200);
        await page.keyboard.press('Escape');
        await dismissAnyOpenDropdown(page, 'after dropdown');

      } else if (activeItem.type === 'rating') {
        const rawTarget = String(activeItem.target || '').trim();
        const ratingVal = /^[1-5]$/.test(rawTarget) ? rawTarget : String(Math.floor(Math.random() * 3) + 3);
        log(`    ⭐ Rating target: "${ratingVal}"`);

        const btnPos = await page.evaluate((val) => {
          const f = document.querySelector('[data-qa-focused="true"]') ||
                    document.querySelector('[data-qa-block="true"][data-qa-focused="true"]');
          if (!f) return null;
          const btns = Array.from(f.querySelectorAll('button, [role="radio"]')).filter(b => {
            const t = (b.innerText || '').trim();
            return t === val || t.startsWith(val + '\n') || t.startsWith(val + ' ');
          });
          if (btns.length > 0) {
            const r = btns[0].getBoundingClientRect();
            return {
              text: btns[0].innerText.trim(),
              cx: Math.round(r.left + r.width / 2),
              cy: Math.round(r.top + r.height / 2)
            };
          }
          return null;
        }, ratingVal);

        if (btnPos) {
          log(`    🎯 Selected rating [${ratingVal}]: "${btnPos.text}" at (${btnPos.cx}, ${btnPos.cy})`);
          await page.mouse.click(btnPos.cx, btnPos.cy);
          await page.waitForTimeout(400);
        } else {
          log(`    Pressing key '${ratingVal}'...`);
          await page.keyboard.press(ratingVal);
          await page.waitForTimeout(300);
        }

        // Check if card auto-advanced; if not, click OK in focused card
        await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]');
          const ok = f?.querySelector('button[data-qa*="ok-button"], button[data-qa*="partial-submission-button"]');
          if (ok) ok.click();
        });
        await page.waitForTimeout(200);

      } else if (activeItem.type === 'multiselect') {
        log(`    ☑️ Selecting multiselect options...`);
        await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]') || document.body;
          const rawBoxes = Array.from(f.querySelectorAll('[role="checkbox"], [data-qa*="choice"], button, label'));
          const validBoxes = rawBoxes.filter(el => {
            const rawText = (el.innerText || '').trim();
            const lower = rawText.toLowerCase();
            const qa = (el.getAttribute('data-qa') || '').toLowerCase();
            if (lower === 'ok' || lower === 'continue' || lower === 'submit' || lower.includes('press enter')) return false;
            if (qa.includes('ok-button') || qa.includes('submit') || qa.includes('continue')) return false;
            const r = el.getBoundingClientRect();
            return rawText.length > 0 && r.width > 20 && r.height > 15;
          });

          const uniqueBoxes = validBoxes.filter((el, idx) => !validBoxes.some((other, oIdx) => oIdx !== idx && other.contains(el)));
          const boxes = uniqueBoxes.length > 0 ? uniqueBoxes : validBoxes;

          if (boxes.length > 0) {
            const maxPick = Math.min(boxes.length, 3);
            const numToPick = Math.floor(Math.random() * maxPick) + 1;
            const shuffled = [...boxes].sort(() => 0.5 - Math.random());
            for (let i = 0; i < numToPick; i++) {
              shuffled[i].scrollIntoView({ behavior: 'instant', block: 'center' });
              shuffled[i].click();
            }
          }

          const ok = f.querySelector('button[data-qa*="ok-button"], button[data-qa*="partial-submission-button"]') ||
                     Array.from(f.querySelectorAll('button')).find(b => (b.innerText || '').toLowerCase().includes('ok'));
          if (ok) ok.click();
        });
        await page.waitForTimeout(300);
        await page.keyboard.press('Enter');

      } else if (activeItem.type === 'ranking') {
        log(`    📊 Solving Ranking Question via Space key sequence...`);
        await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]') ||
                    document.querySelector('[data-qa-block="true"][data-qa-focused="true"]');
          const s0 = f?.querySelector('[aria-roledescription="sortable"]');
          if (s0) {
            s0.scrollIntoView({ behavior: 'instant', block: 'center' });
            s0.focus();
          }
        });
        await page.waitForTimeout(200);
        await page.keyboard.press('Space');
        await page.waitForTimeout(200);
        await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(200);
        await page.keyboard.press('Space');
        await page.waitForTimeout(300);

        await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]');
          const ok = f?.querySelector('button[data-qa*="ok-button"], button[data-qa*="partial-submission-button"]') ||
                     Array.from(f?.querySelectorAll('button') || []).find(b => (b.innerText || '').toLowerCase().includes('ok'));
          if (ok) ok.click();
        });
        await page.waitForTimeout(300);
        await page.keyboard.press('Enter');

      } else if (activeItem.type === 'matrix') {
        log('    🧩 Solving Matrix Dual Ranking (Card 17)...');
        const subBlockCount = await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]');
          return f?.querySelectorAll('[data-qa="block"]').length || 0;
        });

        for (let bIdx = 0; bIdx < subBlockCount; bIdx++) {
          const focused = await page.evaluate((idx) => {
            const f = document.querySelector('[data-qa-focused="true"]');
            const blocks = Array.from(f?.querySelectorAll('[data-qa="block"]') || []);
            const s0 = blocks[idx]?.querySelector('[aria-roledescription="sortable"]');
            if (s0) {
              s0.scrollIntoView({ behavior: 'instant', block: 'center' });
              s0.focus();
              return true;
            }
            return false;
          }, bIdx);

          if (focused) {
            await page.waitForTimeout(200);
            await page.keyboard.press('Space');
            await page.waitForTimeout(200);
            await page.keyboard.press('ArrowDown');
            await page.waitForTimeout(200);
            await page.keyboard.press('Space');
            await page.waitForTimeout(300);
          }
        }

        await page.evaluate(() => {
          const f = document.querySelector('[data-qa-focused="true"]');
          const ok = f?.querySelector('button[data-qa*="partial-submission-button"], button[data-qa*="ok-button"]') ||
                     Array.from(f?.querySelectorAll('button') || []).find(b => (b.innerText || '').toLowerCase().includes('ok'));
          if (ok) {
            ok.scrollIntoView({ behavior: 'instant', block: 'center' });
            ok.click();
          }
        });
        await page.waitForTimeout(400);
        await page.keyboard.press('Enter');

      } else if (activeItem.type === 'text' || activeItem.type === 'email') {
        const isEmail = activeItem.type === 'email';
        let textToFill = '';
        if (isEmail) {
          textToFill = activeItem.target || generateRealisticEmail();
        } else {
          const qTitle = (blockInfo.rawTitle || blockInfo.text || '').toLowerCase();
          if (qTitle.includes('urgent action') || qTitle.includes('demand from companies')) {
            textToFill = synthesizeDynamicText('future_of_work_demand');
          } else if (qTitle.includes('prioritize first') || qTitle.includes('action should they prioritize')) {
            textToFill = synthesizeDynamicText('youth_leadership_action');
          } else if (qTitle.includes('2026') && qTitle.includes('primary demand')) {
            textToFill = synthesizeDynamicText('world_leader_speech');
          } else if (qTitle.includes('change one thing') || qTitle.includes('perceived')) {
            textToFill = synthesizeDynamicText('youth_vision_summary');
          } else if (qTitle.includes('urgent challenge') || qTitle.includes('face globally')) {
            textToFill = synthesizeDynamicText('urgent_challenge');
          } else {
            textToFill = synthesizeDynamicText('future_of_work_demand');
          }
        }
        log(`    ✍️ Dynamic Text Answer: "${textToFill.slice(0, 50)}..."`);

        const inpLoc = page.locator('[data-qa-focused="true"] input, [data-qa-focused="true"] textarea').first();
        if (await inpLoc.isVisible({ timeout: 1500 }).catch(() => false)) {
          await inpLoc.fill(textToFill);
          await page.waitForTimeout(200);
        } else {
          await page.evaluate((val) => {
            const f = document.querySelector('[data-qa-focused="true"]');
            const inp = f?.querySelector('input, textarea');
            if (inp) {
              const proto = inp.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
              const set = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (set) set.call(inp, val);
              else inp.value = val;
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              inp.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }, textToFill);
        }

        if (activeItem.isFinal) {
          if (autoSubmit) {
            log(`\n🚀 Auto-submitting final question for Submission ${runIndex}/${totalRuns}...`);
            await withRetry('Submit final survey', async () => {
              const alreadyThankYou = await page.evaluate(() => {
                return /thank you/i.test(document.body?.innerText || '');
              }).catch(() => false);
              if (alreadyThankYou) return;

              await page.waitForTimeout(500);
              const subLoc = page.locator('[data-qa-focused="true"] button').filter({ hasText: /submit/i }).first();
              if (await subLoc.isVisible({ timeout: 1500 }).catch(() => false)) {
                await subLoc.click({ timeout: 8000 });
                log(`    Submit button clicked via locator.`);
              } else {
                const subClicked = await page.evaluate(() => {
                  const f = document.querySelector('[data-qa-focused="true"]') || document.body;
                  const sub = f.querySelector('button[data-qa*="submit"], button[type="submit"]') ||
                              Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').toLowerCase().includes('submit'));
                  if (sub) {
                    sub.scrollIntoView({ behavior: 'instant', block: 'center' });
                    sub.click();
                    return true;
                  }
                  return false;
                });
                log(`    Submit button clicked via evaluate: ${subClicked}`);
              }
              await page.waitForTimeout(300);
              await page.keyboard.press('Enter');
              await page.waitForTimeout(4000);
            }, { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 10000 });

            const finalScreenshot = path.join(SCREENSHOTS_DIR, `submission_${runIndex}_submitted.png`);
            await page.screenshot({ path: finalScreenshot, fullPage: true }).catch(() => {});
            log(`🎉 Survey #${runIndex} submitted! Confirmation screenshot: ${finalScreenshot}`);
            return { success: true, submitted: true, safetyHalt: true, personaRole: persona.role };
          } else {
            log(`\n🛑 Dry-run mode: Final question reached for Submission ${runIndex}/${totalRuns}! Halting before submission.`);
            await page.waitForTimeout(1000);
            const finalScreenshot = path.join(SCREENSHOTS_DIR, `submission_${runIndex}_preview.png`);
            await page.screenshot({ path: finalScreenshot, fullPage: true }).catch(() => {});
            log(`Saved verification screenshot to: ${finalScreenshot}`);
            return { success: true, submitted: false, safetyHalt: true, personaRole: persona.role };
          }
        } else {
          await page.waitForTimeout(300);
          const okLoc = page.locator('[data-qa-focused="true"] button').filter({ hasText: /ok|submit|continue/i }).first();
          if (await okLoc.isVisible({ timeout: 1000 }).catch(() => false)) {
            await okLoc.click();
          } else {
            await page.evaluate(() => {
              const f = document.querySelector('[data-qa-focused="true"]');
              const ok = f?.querySelector('button[data-qa*="ok-button"], button[data-qa*="submit"], button[data-qa*="partial-submission-button"]') ||
                         Array.from(f?.querySelectorAll('button') || []).find(b => /ok|submit|continue/i.test(b.innerText || ''));
              if (ok) ok.click();
            });
          }
          await page.waitForTimeout(300);
          await page.keyboard.press('Enter');
        }

      } else {
        // Radio / Choice
        const choiceInfo = await page.evaluate((consent) => {
          const f = document.querySelector('[data-qa-focused="true"]') ||
                    document.querySelector('[data-qa-block="true"][data-qa-focused="true"]');
          if (!f) return null;
          const btns = Array.from(f.querySelectorAll('button, [role="radio"], [data-qa*="choice"]')).filter(b => {
            const t = (b.innerText || '').trim().toLowerCase();
            return t !== 'ok' && t !== 'continue' && !t.includes('press enter') && b.getBoundingClientRect().height > 15;
          });

          let chosen = null;
          if (consent) {
            chosen = btns.find(b => (b.innerText || '').toLowerCase().includes('consent'));
          }
          if (!chosen && btns.length > 0) {
            chosen = btns[0];
          }

          if (chosen) {
            const r = chosen.getBoundingClientRect();
            return {
              text: chosen.innerText.slice(0, 30).trim(),
              cx: Math.round(r.left + r.width / 2),
              cy: Math.round(r.top + r.height / 2)
            };
          }
          return null;
        }, Boolean(activeItem.isConsent));

        if (choiceInfo) {
          log(`    🎯 Clicking radio choice: "${choiceInfo.text}" at (${choiceInfo.cx}, ${choiceInfo.cy})...`);
          await page.mouse.click(choiceInfo.cx, choiceInfo.cy);
          await page.waitForTimeout(400);

          await page.evaluate(() => {
            const f = document.querySelector('[data-qa-focused="true"]');
            const ok = f?.querySelector('button[data-qa*="ok-button"], button[data-qa*="partial-submission-button"]');
            if (ok) ok.click();
          });
        }
      }
      return { success: true };
    }

    while (completedSteps < 150 && !safetyHalt) {
      if (runtimeState.isShuttingDown) {
        const abortErr = new Error(`Aborted Submission ${runIndex}/${totalRuns} due to shutdown (${runtimeState.shutdownSignal})`);
        abortErr.isShutdownAbort = true;
        throw abortErr;
      }
      completedSteps++;
      await page.waitForTimeout(400);

      // Pre-step guard: Clear any lingering dropdown or popper from a previous screen
      await dismissAnyOpenDropdown(page, `Step ${completedSteps} start guard`);

      const before = await getActiveBlock(page);

      // Match against known rules
      let activeItem = items.find(it => it.match.test(before.rawTitle) || it.match.test(before.text));
      if (!activeItem && (before.type === 'statement' || /future of work|youth leadership|mental health|global engagement/i.test(before.rawTitle))) {
        activeItem = { type: 'break', target: 'Continue' };
      }

      // Auto-fallback widget inspection if unknown dynamic question
      if (!activeItem) {
        log(`ℹ️ Auto-inspecting dynamic question [${before.counter}]: "${before.title}"`);
        const widgetType = await page.evaluate(() => {
          const focused = document.querySelector('[data-qa-focused="true"]') ||
                          document.querySelector('[data-qa-block="true"][data-qa-focused="true"]');
          const activeBlock = focused || (() => {
            const counters = Array.from(document.querySelectorAll('[data-qa="question-header-counter"], [data-qa*="counter"]'))
              .map(el => ({ el, top: el.getBoundingClientRect().top }))
              .filter(c => c.top >= -50 && c.top < window.innerHeight);
            counters.sort((a, b) => Math.abs(a.top - window.innerHeight * 0.35) - Math.abs(b.top - window.innerHeight * 0.35));
            return counters[0]?.el.closest('[data-qa*="blocktype"], section, form, div[data-block-type], div[data-qa-block="true"]') || document.body;
          })();

          if (activeBlock.querySelector('input[type="email"]')) return 'email';
          if (activeBlock.querySelector('textarea, input[type="text"]')) return 'text';
          const sortableCount = activeBlock.querySelectorAll('[aria-roledescription="sortable"]').length;
          if (sortableCount > 0) {
            return activeBlock.querySelectorAll('[data-qa="block"]').length >= 2 ? 'matrix' : 'ranking';
          }
          if (activeBlock.querySelector('button[data-qa*="combobox-trigger"], [role="combobox"]')) return 'dropdown';
          if (activeBlock.querySelectorAll('fieldset [role="radio"], [data-qa*="matrix"]').length >= 4) return 'matrix';
          const buttons = Array.from(activeBlock.querySelectorAll('button, [role="radio"], [role="button"]'));
          if (buttons.some(b => /^[1-5]$/.test((b.innerText || '').trim()))) return 'rating';
          if (activeBlock.querySelectorAll('[role="checkbox"]').length > 0) return 'multiselect';
          return 'radio';
        });

        if (widgetType === 'rating') {
          activeItem = { type: 'rating', target: '4' };
        } else if (widgetType === 'email') {
          activeItem = { type: 'email', target: answers.email || generateRealisticEmail() };
        } else if (widgetType === 'text') {
          const generatedText = await generateWithOnlineAI(
            `Answer question: ${before.title}`,
            "general",
            "Prioritize sustainable youth innovation, equitable education, and practical skills.",
            { logFn: log }
          );
          activeItem = { type: 'text', target: generatedText };
        } else if (widgetType === 'dropdown' || widgetType === 'multiselect' || widgetType === 'ranking' || widgetType === 'matrix') {
          activeItem = { type: widgetType, target: 'RANDOM' };
        } else {
          activeItem = { type: 'radio', target: 'Yes' };
        }
      }

      log(`\n[STEP ${completedSteps}] Screen [${before.counter}]: "${before.title.slice(0, 65)}" -> ${activeItem.type.toUpperCase()}`);
      log(`    Dynamic Target: ${Array.isArray(activeItem.target) ? activeItem.target.join(', ') : activeItem.target}`);

      // Primary Execution
      const execRes = await executeQuestionAction(activeItem, before);
      if (execRes?.safetyHalt) {
        safetyHalt = true;
        return execRes;
      }

      const after = await waitForActiveBlockToChange(page, before.title);
      log(`    Result Screen After: "${after.title}"`);

      // STUCK RECOVERY MECHANISM:
      // If card did not advance, go 1 step backward and try again.
      // If still stuck, close the form and refill it from scratch.
      if (after.title === before.title && !activeItem.isFinal) {
        log(`⚠️ Card did not advance on Step ${completedSteps} [${before.counter}]: "${before.title.slice(0, 55)}"`);
        log(`    🔙 [STEP BACKWARD & RETRY] Stuck on this question. Navigating 1 step backward...`);

        // 1. Clear any lingering dropdown or overlay
        await dismissAnyOpenDropdown(page, 'pre-backward navigation');
        await clickEmptySpaceAndClearDropdown(page, 'resetting focus before step backward');

        // 2. Click Previous Question button or use PageUp fallback
        const prevBtn = page.locator('button[data-qa="fixed-footer-navigation-previous"], button[aria-label="Navigate to previous question"], button[data-tracking="footer_arrow_up"]').first();
        let wentBackward = false;
        let prevBlock = null;

        if (await prevBtn.isVisible()) {
          log(`    ⬅️ Clicking Previous Question button...`);
          await prevBtn.click();
          prevBlock = await waitForActiveBlockToChange(page, before.title, 3000);
          if (prevBlock.title !== before.title) {
            wentBackward = true;
            log(`    ⏮️ Successfully navigated 1 step backward to [${prevBlock.counter}]: "${prevBlock.title.slice(0, 50)}"`);
          }
        }

        if (!wentBackward && before.counter !== '1') {
          log(`    ⬅️ Previous button not directly responsive, attempting PageUp key...`);
          await page.keyboard.press('PageUp');
          prevBlock = await waitForActiveBlockToChange(page, before.title, 2500);
          if (prevBlock.title !== before.title) {
            wentBackward = true;
            log(`    ⏮️ Successfully navigated 1 step backward via PageUp to [${prevBlock.counter}]: "${prevBlock.title.slice(0, 50)}"`);
          }
        }

        // 3. Return forward to the stuck question
        if (wentBackward) {
          await page.waitForTimeout(600);
          log(`    ➡️ Returning forward to the question to try again...`);
          const nextBtn = page.locator('button[data-qa="fixed-footer-navigation-next"], button[aria-label="Navigate to next question"], button[data-tracking="footer_arrow_down"]').first();
          if (await nextBtn.isVisible()) {
            await nextBtn.click();
          } else {
            await page.keyboard.press('Enter');
          }
          const returnedBlock = await waitForActiveBlockToChange(page, prevBlock.title, 3500);
          log(`    Returned forward to [${returnedBlock.counter}]: "${returnedBlock.title.slice(0, 50)}"`);
        } else {
          log(`    ⚠️ Could not navigate backward (first question or navigation locked). Resetting active state...`);
        }

        // 4. Reset state, re-evaluate and try question action again
        await page.waitForTimeout(400);
        await clickEmptySpaceAndClearDropdown(page, 'fresh start on retry');
        const currentActive = await getActiveBlock(page);
        let retryItem = items.find(it => it.match.test(currentActive.rawTitle) || it.match.test(currentActive.text)) || activeItem;

        log(`    🔁 Re-attempting question [${currentActive.counter}]: "${currentActive.title.slice(0, 50)}"...`);
        const retryRes = await executeQuestionAction(retryItem, currentActive);
        if (retryRes?.safetyHalt) {
          safetyHalt = true;
          return retryRes;
        }

        let afterRetry = await waitForActiveBlockToChange(page, currentActive.title, 3500);
        log(`    Result Screen After Retry: "${afterRetry.title}"`);

        // If card still did not advance, try keyboard confirm
        if ((afterRetry.title === currentActive.title || afterRetry.title === before.title) && !retryItem.isFinal) {
          log(`    ⚠️ Card still on same screen. Attempting keyboard confirm (Enter)...`);
          await page.keyboard.press('Enter');
          await page.waitForTimeout(600);
          afterRetry = await waitForActiveBlockToChange(page, currentActive.title, 2500);
        }

        // 5. If STILL stuck: automatically close form and trigger refill
        if ((afterRetry.title === before.title || afterRetry.title === currentActive.title) && !retryItem.isFinal) {
          log(`\n🚨 PERSISTENT STUCK ERROR: Question [${before.counter}] "${before.title.slice(0, 55)}" is STILL unable to go forward after going backward and retrying!`);
          log(`🛑 Automatically closing the form and refilling it from scratch...`);

          const safeCounter = String(before.counter || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
          const stuckScreenshot = path.join(SCREENSHOTS_DIR, `submission_${runIndex}_stuck_q${safeCounter}_before_refill.png`);
          await page.screenshot({ path: stuckScreenshot, fullPage: true }).catch(() => {});

          const stuckError = new Error(`Form stuck on Question [${before.counter}]: "${before.title.slice(0, 55)}". Closed to refill.`);
          stuckError.isStuckNeedsRefill = true;
          throw stuckError;
        } else {
          log(`    ✅ Step backward & retry successful! Screen advanced to: "${afterRetry.title}"`);
        }
      }
    }

    log(`\n🎉 Survey completed for Submission ${runIndex}/${totalRuns}!`);
    return { success: true, submitted: autoSubmit, personaRole: persona.role };

  } catch (err) {
    if (err.isShutdownAbort) {
      log(`\n🛑 Submission ${runIndex}/${totalRuns} interrupted by shutdown signal.`);
    } else if (err.isStuckNeedsRefill) {
      log(`\n⚠️ Submission ${runIndex}/${totalRuns} needs refill: ${err.message}`);
    } else {
      hadFatalError = true;
      log(`\n💥 RUNNER ERROR on Submission ${runIndex}/${totalRuns}: ${err.message}\n${err.stack}`);
      if (page && !page.isClosed()) {
        const errScreenshot = path.join(SCREENSHOTS_DIR, `submission_${runIndex}_error.png`);
        await page.screenshot({ path: errScreenshot, fullPage: true }).catch(() => {});
      }
    }
    throw err;
  } finally {
    await browserManager.closeIterationSession(page, context, {
      keepOpen,
      hadFatalError
    });
    log(`Context/Page closed for Submission ${runIndex}/${totalRuns}.\n`);
  }
}

function cleanupTempDir() {
  try {
    fs.rmSync(WORKER_TMP_DIR, { recursive: true, force: true });
  } catch (_) {}
}

// Main Batch Loop
(async () => {
  const slowMo = config.isHeaded ? 120 : 40;
  const browserManager = createBrowserManager({
    headless: config.headless,
    slowMo,
    devtools: config.isDebug,
    recycleEvery: config.recycleEvery,
    workerTempDir: WORKER_TMP_DIR
  });

  let successCount = 0;
  let failureCount = 0;
  let lastCompletedIndex = 0;
  let startIndex = 1;

  if (config.resume) {
    const existingCheckpoint = readCheckpointLocal();
    if (existingCheckpoint && typeof existingCheckpoint.lastCompletedIndex === 'number') {
      lastCompletedIndex = existingCheckpoint.lastCompletedIndex;
      successCount = existingCheckpoint.successCount || 0;
      failureCount = existingCheckpoint.failureCount || 0;
      startIndex = lastCompletedIndex + 1;
      log(`🔁 Resuming worker from local checkpoint at submission ${startIndex}/${config.targetCount} (prev success=${successCount}, failed=${failureCount}).`);
    }
  }

  let shutdownPromise = null;
  async function handleShutdown(signal) {
    if (shutdownPromise) {
      log(`⚠️ Received second ${signal} during shutdown; forcing immediate exit.`);
      cleanupTempDir();
      process.exit(1);
    }

    runtimeState.isShuttingDown = true;
    runtimeState.shutdownSignal = signal;
    wakeAllSleeps();

    shutdownPromise = (async () => {
      log(`\n🛑 Received ${signal}. Closing active browser resources and flushing checkpoints...`);
      const forceExitTimer = setTimeout(() => {
        log('⏰ Shutdown cleanup exceeded 10s timeout; forcing exit.');
        cleanupTempDir();
        process.exit(1);
      }, 10000);
      if (typeof forceExitTimer.unref === 'function') forceExitTimer.unref();

      try {
        await browserManager.closeAllOnShutdown();
        await saveCheckpointExternally({
          workerId: config.workerId,
          totalWorkers: config.totalWorkers,
          status: 'interrupted',
          signal,
          lastCompletedIndex,
          targetCount: config.targetCount,
          successCount,
          failureCount,
          updatedAt: new Date().toISOString()
        });
      } finally {
        clearTimeout(forceExitTimer);
        cleanupTempDir();
      }
      log(`👋 Shutdown complete. Progress saved up to item ${lastCompletedIndex}/${config.targetCount}.`);
      process.exit(0);
    })();
  }

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));

  log('================================================================');
  log(`🚀 STARTING BATCH TYPEFORM AUTOMATION ${WORKER_TAG} (${config.targetCount} SUBMISSIONS)`);
  log(`🎯 Target URL: ${FORM_URL}`);
  log(`⚙️ Config: Worker=${config.workerId}/${config.totalWorkers} | Headless=${config.headless} | Auto-Submit=${config.autoSubmit} | Target Count=${config.targetCount}`);
  log(`🛡️ Safety: RecycleEvery=${config.recycleEvery} | Delay=${config.minDelayMs}-${config.maxDelayMs}ms | InitialJitterMax=${config.initialJitterMaxMs}ms | MaxRuntimeMin=${config.maxRuntimeMinutes || 'unlimited'}`);
  log(`💾 Paths: Log=${path.basename(LOG_FILE)} | StateDir=${WORKER_STATE_DIR} | Screenshots=${SCREENSHOTS_DIR}`);
  if (config.persistenceWebhookUrl) {
    log(`🌐 External Persistence: Enabled (webhook configured)`);
  } else {
    log(`💾 External Persistence: Local JSONL/checkpoint only (set PERSISTENCE_WEBHOOK_URL to stream off ephemeral CI runners)`);
  }
  log('================================================================\n');

  if (config.initialJitterMaxMs > 0 && !runtimeState.isShuttingDown) {
    const startupJitter = randomBetween(0, config.initialJitterMaxMs);
    log(`⏱️ Startup stagger jitter: waiting ${startupJitter}ms before starting to avoid thundering herd...`);
    await sleepInterruptible(startupJitter);
  }

  const MAX_REFILL_ATTEMPTS = 5;

  for (let i = startIndex; i <= config.targetCount; i++) {
    if (runtimeState.isShuttingDown) break;

    if (config.maxRuntimeMinutes > 0) {
      const elapsedMinutes = (Date.now() - runtimeState.startedAtMs) / 60000;
      if (elapsedMinutes >= config.maxRuntimeMinutes) {
        log(`⏰ Reached safety runtime cap (${elapsedMinutes.toFixed(1)}m / ${config.maxRuntimeMinutes}m). Stopping cleanly before CI job timeout.`);
        await saveCheckpointExternally({
          workerId: config.workerId,
          totalWorkers: config.totalWorkers,
          status: 'runtime_limit_reached',
          lastCompletedIndex,
          targetCount: config.targetCount,
          successCount,
          failureCount,
          updatedAt: new Date().toISOString()
        });
        break;
      }
    }

    const workItem = await fetchNextQueueItem(config.workerId, config.totalWorkers, i);
    const itemStartMs = Date.now();
    let attempt = 0;
    let submissionDone = false;
    let itemStatus = 'failed';
    let lastErrMessage = null;
    let personaRole = null;

    while (attempt < MAX_REFILL_ATTEMPTS && !submissionDone && !runtimeState.isShuttingDown) {
      attempt++;
      if (attempt > 1) {
        log(`\n================================================================`);
        log(`🔄 [REFILL/RETRY ATTEMPT ${attempt}/${MAX_REFILL_ATTEMPTS}] Submission ${i}/${config.targetCount} (Global #${workItem.globalIndex})...`);
        log(`================================================================`);
      } else {
        log(`\n################################################################`);
        log(`▶ SUBMISSION ${i} OF ${config.targetCount} (Global #${workItem.globalIndex}) IN PROGRESS...`);
        log(`################################################################`);
      }

      try {
        const res = await fillSingleForm(i, config.targetCount, {
          isHeaded: config.isHeaded,
          autoSubmit: config.autoSubmit,
          keepOpen: config.keepOpen,
          browserManager,
          globalIndex: workItem.globalIndex
        });
        personaRole = res?.personaRole || null;
        if (res?.submitted) {
          successCount++;
          itemStatus = 'submitted';
          log(`✅ Submission ${i}/${config.targetCount} submitted successfully! (Total success: ${successCount})`);
        } else {
          successCount++;
          itemStatus = 'dry_run_filled';
          log(`⏸️ Submission ${i}/${config.targetCount} filled (dry-run preview).`);
        }
        submissionDone = true;
      } catch (err) {
        lastErrMessage = err.message;
        if (err.isShutdownAbort || runtimeState.isShuttingDown) {
          itemStatus = 'interrupted';
          break;
        }

        const retryableAttempt = attempt < MAX_REFILL_ATTEMPTS && (err.isStuckNeedsRefill || isTransientError(err));
        if (retryableAttempt) {
          const backoffMs = Math.min(20000, 1500 * Math.pow(2, attempt - 1)) + randomBetween(200, 1200);
          log(`🔄 ${err.isStuckNeedsRefill ? 'Question stuck; form closed cleanly' : 'Transient error occurred'}. Retrying submission ${i} in ${backoffMs}ms...`);
          await sleepInterruptible(backoffMs);
          continue;
        }

        failureCount++;
        itemStatus = 'failed';
        log(`❌ Submission ${i}/${config.targetCount} permanently failed after ${attempt} attempt(s): ${err.message}`);
        break;
      }
    }

    if (runtimeState.isShuttingDown) {
      break;
    }

    lastCompletedIndex = i;
    const itemRecord = {
      timestamp: new Date().toISOString(),
      workerId: config.workerId,
      totalWorkers: config.totalWorkers,
      runIndex: i,
      globalIndex: workItem.globalIndex,
      status: itemStatus,
      attempts: attempt,
      durationMs: Date.now() - itemStartMs,
      personaRole,
      error: itemStatus === 'failed' ? lastErrMessage : null
    };
    const checkpointData = {
      workerId: config.workerId,
      totalWorkers: config.totalWorkers,
      status: 'running',
      lastCompletedIndex,
      targetCount: config.targetCount,
      successCount,
      failureCount,
      updatedAt: new Date().toISOString()
    };

    // Persist immediately after each item completes so ephemeral runner crashes don't lose prior work
    await persistResultImmediately(itemRecord, checkpointData);

    if (i < config.targetCount && !runtimeState.isShuttingDown) {
      const delayMs = randomBetween(config.minDelayMs, config.maxDelayMs);
      log(`⏳ Waiting ${delayMs}ms (jitter ${config.minDelayMs}-${config.maxDelayMs}ms) before next submission (${i + 1}/${config.targetCount})...`);
      await sleepInterruptible(delayMs);
    }
  }

  if (!runtimeState.isShuttingDown) {
    if (!config.keepOpen) {
      await browserManager.closeBrowserSafely('batch completed');
      cleanupTempDir();
    }

    await saveCheckpointExternally({
      workerId: config.workerId,
      totalWorkers: config.totalWorkers,
      status: 'completed',
      lastCompletedIndex,
      targetCount: config.targetCount,
      successCount,
      failureCount,
      updatedAt: new Date().toISOString()
    });

    log('\n================================================================');
    log(`🏁 ALL BATCH SUBMISSIONS COMPLETED ${WORKER_TAG}!`);
    log(`📊 Final Results:`);
    log(`   - Total Target:   ${config.targetCount}`);
    log(`   - ✅ Successful:   ${successCount}`);
    log(`   - ❌ Failed:       ${failureCount}`);
    log(`   - 💾 Results:      ${RESULTS_FILE}`);
    log(`   - 📌 Checkpoint:   ${CHECKPOINT_FILE}`);
    log('================================================================\n');
  }
})();
