// Mind Your Digits v20261220.04.04
// Deferred until the page is parsed. Keep game state private to this window.

(() => {
    'use strict';

    // ========================================================================
    // 01 / DOM helper, palette, preferences and persisted training data
    // Legacy storage keys are intentionally retained to preserve existing player history.
    // ========================================================================
    const getElement = (id) => document.getElementById(id);
    const arena = getElement('arena');
    // CSS owns both palettes. Keep references on the elements so a color
    // change also updates sparks that are already in flight.
    const palette = Array.from({ length: 10 }, (_, digit) => `var(--digit-${digit})`);

    const SETTINGS_STORAGE_KEY = 'dibeneditto.number-memory.v1';
    const TRAINING_STORAGE_KEY = 'dibeneditto.number-memory.training.v2';
    const DEFAULT_DIGITS = 3;
    const MAX_DIGITS = 18;
    const SET_GOAL = 3;
    const SET_WINDOW = 5;
    const HELP_WINDOW = 8;
    const MIN_HELP_ROUNDS = 4;
    const MASTERY_DAYS = 3;

    // A malformed option should only reset that option. Starting lengths require
    // at least one digit, while a personal best of zero means no score yet.
    function clampDigitCount(value, minimum = 1, fallback = DEFAULT_DIGITS) {
        const digits = Math.floor(Number(value) || fallback);
        return Math.max(minimum, Math.min(MAX_DIGITS, digits));
    }

    // Settings and achievements can fall back to defaults if storage is blocked.
    // Answer history has separate recovery rules in section 07 because a failed
    // read must never cause us to overwrite a player's existing records.
    function readOptions(key) {
        try {
            return JSON.parse(localStorage.getItem(key)) ?? {};
        } catch {
            return {};
        }
    }

    function loadPreferences() {
        const saved = readOptions(SETTINGS_STORAGE_KEY);
        const best = {};
        for (const category of ['plain', 'color', 'plainUntimed', 'colorUntimed']) {
            best[category] = clampDigitCount(saved.best?.[category], 0, 0);
        }

        return {
            sound: saved.sound !== false,
            color: saved.color !== false,
            insights: saved.insights !== false,
            tips: saved.tips !== false,
            untimed: saved.untimed !== false,
            shortcuts: saved.shortcuts !== false,
            autoSubmit: saved.autoSubmit === true,
            startDigits: clampDigitCount(saved.startDigits),
            best,
        };
    }

    function loadTraining() {
        const saved = readOptions(TRAINING_STORAGE_KEY);
        // The legacy mastery flag represents a completed level. Keep every
        // earned title, but never manufacture practice dates for old scores.
        const mastery = saved.mastery;
        const completionDates = {};
        for (const [key, dates] of Object.entries(saved.completionDates || {})) {
            if (!Array.isArray(dates) || mastery?.[key] !== true) continue;
            const valid = dates.filter(
                (day) => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
            );
            completionDates[key] = [...new Set(valid)].slice(0, MASTERY_DAYS);
        }
        return {
            completionDates,
            mastery:
                mastery && typeof mastery === 'object' && !Array.isArray(mastery) ? mastery : {},
            learned: Array.isArray(saved.learned) ? saved.learned.filter(Number.isInteger) : [],
            bestStreak: Math.max(0, Number(saved.bestStreak) || 0),
            patterns: saved.patterns === true,
            celebrations: saved.celebrations !== false,
        };
    }

    const prefs = loadPreferences();
    const training = loadTraining();

    function saveOptions(key, options) {
        try {
            localStorage.setItem(key, JSON.stringify(options));
        } catch {
            // The current window keeps the selected options in memory.
        }
    }

    function savePreferences() {
        prefs.startDigits = digitCount;
        saveOptions(SETTINGS_STORAGE_KEY, prefs);
    }

    function saveTraining() {
        saveOptions(TRAINING_STORAGE_KEY, training);
    }

    // ========================================================================
    // 02 / Challenge configuration and in-session mastery
    // Use the actual digit count during play. Only saved history and CSV files
    // need the older numeric level encoding, which reserves three slots per length.
    // ========================================================================
    const LEVELS_PER_DIGIT = 3;
    const LAST_STORED_LEVEL = MAX_DIGITS * LEVELS_PER_DIGIT - 1;
    const TIME_FACTORS = [1, 0.9, 0.8, 0.7, 0.6];

    function storedLevelFor(digits) {
        return (digits - 1) * LEVELS_PER_DIGIT;
    }

    // Show the same duration on the challenge button, the timer and the stats.
    // The step is independent of the length and resets on a new difficulty.
    function studyDurationMs(digits, step) {
        return Math.round((2000 + 1500 * digits) * TIME_FACTORS[step]);
    }

    function formatSeconds(milliseconds) {
        return (milliseconds / 1000).toFixed(1);
    }

    // A lesson or a retry gets unlimited viewing time even in a timed challenge.
    // Keep that distinction when writing statistics and score categories.
    function isUntimedRound() {
        return prefs.untimed || guidedRound || retryRound;
    }

    let digitCount = DEFAULT_DIGITS;
    let speedStep = 0;
    let streak = 0;
    let bestStreak = 0;
    let lastWasWarmup = false;

    // The target length can change as soon as an answer is graded. Keep the
    // original number and answer for the review and any voluntary retry.
    let phase = 'ready';
    let sequence = '';
    let answer = '';
    // Freeze the submission mode during entry. Changing a preference must
    // never grade the answer currently being reviewed.
    let submitOnLastDigit = false;
    let corrections = 0;
    let lastSequence = '';
    let priorCompleted = '';
    let retryRound = false;
    let retryPending = false;
    let guidedRound = false;
    let pendingLesson = true;
    let lessonExamplePending = false;
    let lessonSequence = '';
    let lessonShownAt = 0;

    let studyStarted = 0;
    let viewedMs = 0;
    let timeout = 0;
    let frame = 0;
    let token = 0;
    let confettiTimer = 0;
    let audio = null;
    let master = null;

    // Only incomplete sets and the remaining wait between suggestions survive
    // a challenge switch. The eight-round sample always starts fresh on entry.
    // None of these session details belong in the permanent achievement data.
    const challenges = new Map();
    let progress;
    const helpResults = [];
    let advice = {};
    let expiredSuccess = false;

    const masteryKey = () =>
        [
            digitCount,
            mode(),
            prefs.untimed ? 'untimed' : 'timed' + speedStep,
            training.patterns ? 'patterns' : 'standard',
        ].join(':');

    // Derive completion from the same marks the player sees. No separate
    // counter or completion flag can drift out of sync with this short list.
    function createProgress(key) {
        return {
            key,
            marks: [],
            cooldown: 0,
            get correctCount() {
                return this.marks.filter(Boolean).length;
            },
            get complete() {
                return this.correctCount === SET_GOAL;
            },
        };
    }

    function beginSetIfNeeded() {
        // Leave the winning marks visible through feedback only. Starting
        // another set at this difficulty must preserve the coaching sample.
        if (progress.complete) progress.marks = [];
        expiredSuccess = false;
    }

    function loadChallengeProgress() {
        const key = masteryKey();
        if (!challenges.has(key)) challenges.set(key, createProgress(key));
        progress = challenges.get(key);
        beginSetIfNeeded();
        helpResults.length = 0;
        advice = {};
    }

    function clearSessionProgress() {
        challenges.clear();
        streak = 0;
        lastWasWarmup = false;
    }

    function masteryStatus(key) {
        const days = training.completionDates[key]?.length || 0;
        if (!days) return 'Previous completion';
        return days === MASTERY_DAYS ? 'Mastered' : `Mastery · ${days} of ${MASTERY_DAYS} days`;
    }

    // Keep partial progress tied to its challenge. A settings change can switch which
    // progress is visible without erasing the current streak.
    function changeChallenge(applyChange) {
        applyChange();
        loadChallengeProgress();
        savePreferences();
        saveTraining();
        refreshStats();
    }

    // ========================================================================
    // 03 / Teaching content and optional tips
    // Lesson examples use the actual playable number, not an unrelated sample.
    // ========================================================================
    const techniques = [
        [
            'Mental rehearsal (silent repetition)',
            'Say the digits silently to yourself, in the same order, until you can repeat them without looking.',
        ],
        [
            'Chunking',
            'Combine digits into small groups; remember each group, then join them in order.',
        ],
        [
            'Connect to familiar numbers',
            'Look for dates, ages or familiar numbers. Keep any unmatched digits in order.',
        ],
        ['Rhythmic grouping', 'Repeat two or three small groups with a comfortable mental rhythm.'],
        ['Phone-style grouping', 'Try groups of three or four, like the parts of a phone number.'],
        [
            'Connect to meaningful numbers',
            'Use familiar years or meaningful groups only when they actually fit.',
        ],
        ['Remembering several groups', 'Rehearse each group, then repeat the whole sequence.'],
        [
            'Groups within groups',
            'Remember small groups, then combine them into a larger familiar structure.',
        ],
        [
            'Your own memory tricks',
            'Combine rehearsal, chunks and personal associations. Try different group sizes to see what works.',
        ],
    ];
    const techniqueIndex = (n) => Math.max(0, Math.min(techniques.length - 1, n - 3));
    const generalTips = [
        'On your next study round, look away briefly and try recalling the whole number before tapping I’m ready.',
        'Read the number slowly once, then repeat it mentally without moving your lips.',
        'Notice the order of the digits. Recall the beginning, then the rest in sequence.',
        'Try to picture the digits in your mind after looking away.',
        'Notice any repeated digit and remember where it appears each time.',
        'Take your time. Try recalling the entire number once before hiding it.',
    ];
    const groupTips = [
        'Try small groups of two or three digits instead of remembering each digit separately.',
        'Give each group a gentle rhythm, then join the groups in order.',
        'Look for a familiar number inside the sequence. Remember the remaining digits around it.',
        'Pay extra attention to the middle of the number, not just its beginning and end.',
        'Rehearse one group, add the next group, and repeat both together.',
        'Try a different grouping if the first one feels awkward. There is no single best strategy.',
        'If you spot a repeated group, remember its pattern and its exact location.',
    ];
    let tipCursor = 0;
    function nextTip(n, value = sequence) {
        let pool = n >= 4 ? generalTips.concat(groupTips) : generalTips.slice();
        if (value && new Set(value).size === value.length)
            pool = pool.filter(
                (t) => !t.includes('repeated digit') && !t.includes('repeated group')
            );
        return pool[tipCursor++ % pool.length];
    }

    function tipElement(tag, text) {
        const el = element(tag, text);
        el.dataset.memoryTip = 'true';
        return el;
    }

    function showStudyTip(n) {
        placeTraining(false);
        const el = getElement('trainingCard');
        el.dataset.tipOnly = 'true';
        el.replaceChildren(element('h3', 'Memory tip'), element('p', nextTip(n)));
        el.hidden = false;
    }

    function learnedTechnique(n) {
        if (!prefs.tips) return;
        const i = techniqueIndex(n);
        if (!training.learned.includes(i)) {
            training.learned.push(i);
            saveTraining();
        }
    }

    function element(tag, text, cls) {
        const el = document.createElement(tag);
        el.textContent = text;
        if (cls) el.className = cls;
        return el;
    }

    // The action type determines styling. Changing the wording of a button
    // must never change its appearance or the behavior attached to it.
    function addChoice(container, type, title, detail, onChoose) {
        const button = element('button', title, 'secondary');
        button.dataset.choice = type;
        button.type = 'button';
        if (detail) button.append(element('small', detail));
        button.addEventListener('click', onChoose);
        container.append(button);
        return button;
    }

    function placeTraining(before = false) {
        const el = getElement('trainingCard');
        const action = getElement('action');
        // Completion temporarily nests the action inside the training card.
        // A settings change can rebuild feedback without calling show() first.
        // Restore the button before moving or emptying its former parent.
        if (el.contains(action)) getElement('actionHome').after(action);
        if (before) action.before(el);
        else if (showingNumber()) getElement('skip').after(el);
        else action.after(el);
    }

    // A single randomly generated sequence is shared by the lesson, arena and recall.
    function formatLessonExample(s) {
        const n = s.length;
        const groups =
            n <= 3
                ? Array(n).fill(1)
                : {
                      4: [2, 2],
                      5: [4, 1],
                      6: [3, 3],
                      7: [3, 4],
                      8: [4, 4],
                      9: [3, 3, 3],
                      10: [3, 3, 4],
                  }[n] || Array(Math.ceil(n / 3)).fill(3);
        let pos = 0;
        return groups
            .map((size) => {
                const chunk = s.slice(pos, pos + size);
                pos += size;
                return chunk;
            })
            .filter(Boolean)
            .join(' · ');
    }

    function showLesson(n) {
        lessonSequence = makeSequence(n, true);
        lessonExamplePending = true;
        lessonShownAt = performance.now();
        drawDigits(lessonSequence);
        getElement('action').textContent = 'I’m ready';
        placeTraining(false);
        const [title, tip] = techniques[techniqueIndex(n)];
        const el = getElement('trainingCard');
        el.dataset.tipOnly = 'true';
        el.replaceChildren(element('h3', title), element('p', tip));
        if (n >= 4) el.append(element('p', formatLessonExample(lessonSequence), 'example'));
        el.append(element('p', nextTip(n, lessonSequence)));
        el.hidden = false;
    }

    // ========================================================================
    // 04 / Permanent achievements and progress display
    // Achievement titles are derived from completed mastery records.
    // ========================================================================
    function highestCompletedLength() {
        return Math.max(
            0,
            ...Object.keys(training.mastery)
                .filter(
                    (k) =>
                        /^[0-9]+:(color|plain):(untimed|timed[0-4]):standard$/.test(k) &&
                        training.mastery[k] === true
                )
                .map((k) => Number(k.split(':')[0]))
        );
    }

    const achievementTitles = {
        3: 'First Steps',
        5: 'Finding Your Rhythm',
        7: 'Memory Milestone',
        9: 'Beyond Seven',
        12: 'Recall Expert',
        15: 'Recall Master',
        18: 'Mind Your Digits Champion',
    };

    function earnedModes(n) {
        return [
            ...new Set(
                Object.keys(training.mastery)
                    .filter(
                        (k) =>
                            training.mastery[k] === true &&
                            Number(k.split(':')[0]) === n &&
                            /^[0-9]+:(color|plain):(untimed|timed[0-4]):(standard|patterns)$/.test(
                                k
                            )
                    )
                    .map((k) =>
                        k.split(':')[3] === 'patterns' ? 'Easy patterns' : 'Standard numbers'
                    )
            ),
        ];
    }

    function trophy() {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.7');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        const p = document.createElementNS(svg.namespaceURI, 'path');
        p.setAttribute(
            'd',
            'M8 21h8M12 17v4M7 4h10v7a5 5 0 0 1-10 0V4ZM7 6H3v2a4 4 0 0 0 4 4M17 6h4v2a4 4 0 0 1-4 4'
        );
        svg.append(p);
        return svg;
    }

    function renderMilestones(el) {
        el.append(element('h3', 'Achievement titles'));
        const list = element('div', '', 'milestoneList');
        for (const [n, title] of Object.entries(achievementTitles)) {
            const modes = earnedModes(Number(n)),
                row = element('div', '', 'milestoneItem');
            row.dataset.earned = String(modes.length > 0);
            const info = element('div', '');
            info.append(
                element('strong', title),
                element('small', modes.length ? 'Earned · ' + modes.join(' / ') : 'Not yet earned')
            );
            row.append(element('span', n, 'milestoneLength'), info);
            list.append(row);
        }
        el.append(list);
    }

    function renderProgress() {
        const el = getElement('progressBody');
        // Match the bold labels in Settings help while keeping saved values
        // as text nodes, separate from the markup.
        const summary = element('p', '');
        summary.append(
            element('strong', 'Highest level completed with standard numbers:'),
            ` ${highestCompletedLength() || 'Not yet'} · `,
            element('strong', 'Best streak:'),
            ` ${training.bestStreak}`
        );
        el.replaceChildren(summary);
        renderMilestones(el);
        const entries = Object.keys(training.mastery)
            .filter((k) => training.mastery[k] === true)
            .sort((a, b) => parseInt(a) - parseInt(b));
        for (const k of entries) {
            const [n, c, t, p] = k.split(':');
            el.append(
                element(
                    'p',
                    `${n} digits · ${c === 'color' ? 'Color' : 'No color'} · ${t === 'untimed' ? 'Untimed' : 'Timed, speed ' + (Number(t.slice(5)) + 1)} · ${p === 'patterns' ? 'Pattern practice' : 'Standard'} · ${masteryStatus(k)}`
                )
            );
        }
        for (let i = 0; i < techniques.length; i++) {
            const [title, tip] = techniques[i];
            const item = element('p', '');
            const label = training.learned.includes(i) ? 'Introduced:' : 'Explore:';
            item.append(element('strong', label), ` ${title} — ${tip}`);
            el.append(item);
        }
    }

    // ========================================================================
    // 05 / Fireworks
    // Respect reduced motion, the celebration preference and the selected color mode.
    // ========================================================================

    // Cancel the pending cleanup before starting a new burst. Otherwise a
    // previous celebration could hide the new sparks in the middle of a launch.
    function stopFireworks() {
        clearTimeout(confettiTimer);
        const layer = getElement('confetti');
        layer.hidden = true;
        layer.replaceChildren();
    }

    // Vary launch spacing separately from burst size so longer sequences feel
    // more rewarding without overwhelming small screens.
    function celebrate(amount) {
        if (!training.celebrations || matchMedia('(prefers-reduced-motion: reduce)').matches)
            return;
        const el = getElement('confetti');
        stopFireworks();
        el.hidden = false;
        const w = el.clientWidth || innerWidth,
            h = el.clientHeight || innerHeight;
        const radius = Math.min(w * 0.23, h * 0.19, 145),
            colors = [2, 5, 3, 7, 6, 4, 8].map((digit) => palette[digit]);
        // One burst per completed digit, with a bounded particle budget and irregular launch intervals.
        const total = clampDigitCount(amount);
        let launchDelay = 0;
        const bursts = Array.from(
            {
                length: total,
            },
            (_, i) => {
                if (i)
                    launchDelay +=
                        total > 5 ? 100 + Math.random() * 210 : 140 + Math.random() * 240;
                const jitter = total > 6 ? (Math.random() - 0.5) * 0.12 : 0;
                return {
                    x: total === 1 ? 0.5 : [0.29, 0.72, 0.52, 0.23, 0.78, 0.44][i % 6] + jitter,
                    y:
                        total === 1
                            ? 0.27
                            : [0.29, 0.22, 0.43, 0.48, 0.38, 0.16][i % 6] +
                              (total > 6 ? (Math.random() - 0.5) * 0.1 : 0),
                    d: launchDelay,
                };
            }
        );
        const put = (cls, props) => {
            const p = document.createElement('i');
            p.className = cls;
            for (const [k, v] of Object.entries(props)) p.style.setProperty('--' + k, v);
            el.append(p);
        };
        const px = (n) => n.toFixed(2) + 'px',
            ms = (n) => n.toFixed(0) + 'ms',
            deg = (n) => n.toFixed(2) + 'deg';
        for (const [index, b] of bursts.entries()) {
            const c = colors[index % colors.length],
                x = w * b.x,
                y = h * b.y,
                rise = 460 + (index % 3) * 35,
                launchX = w * 0.5 - x,
                launchY = h - y + 15;
            const origin = {
                x: px(x),
                y: px(y),
                c,
            };
            put('fireworkRocket', {
                ...origin,
                launchX: px(launchX),
                launchY: px(launchY),
                tilt: deg((-Math.atan2(launchX, launchY) * 180) / Math.PI),
                rise: ms(rise),
                delay: ms(b.d),
            });
            const count = Math.max(8, Math.min(30, Math.floor(360 / total))),
                offset = Math.random() * Math.PI * 2;
            for (let i = 0; i < count; i++) {
                const a = offset + (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.12,
                    r = radius * (0.65 + Math.random() * 0.35),
                    dx = Math.cos(a) * r,
                    dy = Math.sin(a) * r,
                    gravity = radius * 0.28;
                const angle = (a * 180) / Math.PI;
                put('fireworkSpark', {
                    ...origin,
                    c: i % 5 === 0 ? 'var(--spark-tip)' : c,
                    delay: ms(b.d + rise),
                    life: ms(880 + Math.random() * 170),
                    size: px(5 + Math.random() * 8),
                    angle: deg(angle),
                    fallAngle: deg((Math.atan2(dy + gravity, dx) * 180) / Math.PI),
                    midX: px(dx * 0.82),
                    midY: px(dy * 0.82 + gravity * 0.35),
                    endX: px(dx),
                    endY: px(dy + gravity),
                });
            }
        }
        confettiTimer = setTimeout(stopFireworks, launchDelay + 1700);
    }

    // ========================================================================
    // 06 / Difficulty choices and feedback coaching
    // User-selected color is never automatically restored by an easier challenge.
    // ========================================================================
    // A change in length opens a fresh example. A change in timing, color or
    // number style can start immediately at the current length.
    function chooseChallenge(applyChange, showExample = false) {
        changeChallenge(applyChange);
        pendingLesson = showExample;
        retryPending = false;
        if (showExample) {
            showChallengeLesson();
            getElement('action').focus({ preventScroll: true });
        } else {
            start();
        }
    }

    function showChallengeLesson() {
        phase = 'lesson';
        show({
            tag: 'New challenge',
            title: `Practice ${digitCount} digits`,
            detail: 'Remember the number at your own pace.',
            button: 'I’m ready',
        });
        showLesson(digitCount);
    }

    // When a level is complete, offer only the next available speed.
    // Derive the text and the actual speed from the same step.
    function addTimerChoice(choices) {
        const nextStep = prefs.untimed ? 0 : speedStep + 1;
        if (nextStep >= TIME_FACTORS.length) return;
        const label = prefs.untimed ? 'Use timer' : 'Shorter timer';
        const seconds = formatSeconds(studyDurationMs(digitCount, nextStep));
        addChoice(choices, 'time', label, `${seconds} seconds`, () =>
            chooseChallenge(() => {
                prefs.untimed = false;
                speedStep = nextStep;
            })
        );
    }

    function renderCompletionChoices(card) {
        card.classList.add('completionCard');
        getElement('stageTitle').prepend(trophy());
        const title = achievementTitles[sequence.length];
        if (title) card.append(element('p', title, 'completionTitle'));

        if (sequence.length === MAX_DIGITS) {
            const finishButton = addChoice(
                card,
                'finish',
                'Celebrate & save score',
                '',
                openSessionSummary
            );
            finishButton.classList.add('completionPrimary');
        } else if (digitCount < MAX_DIGITS) {
            const next = addChoice(card, 'length', `Try ${digitCount + 1} digits`, '', () =>
                chooseChallenge(() => {
                    digitCount++;
                    speedStep = 0;
                }, true)
            );
            next.classList.add('completionPrimary');
        }

        // Move the existing button rather than duplicating its listeners.
        // placeTraining restores it before the next feedback card is built.
        card.append(getElement('action'));
        const choices = element('div', '', 'completionChoices');
        addTimerChoice(choices);
        if (prefs.color) {
            addChoice(choices, 'color', 'No color', '', () =>
                chooseChallenge(() => (prefs.color = false))
            );
        }
        if (training.patterns) {
            addChoice(choices, 'standard', 'Standard numbers', '', () =>
                chooseChallenge(() => (training.patterns = false))
            );
        }
        if (choices.children.length) {
            card.append(element('p', 'Other challenges', 'completionLabel'), choices);
        }
    }

    function renderPracticeChoices(card) {
        if (!retryRound) card.append(tipElement('h3', 'Try a different approach'));
        card.append(tipElement('p', advice.tip || nextTip(sequence.length)));
        const explanation = retryRound
            ? 'Practice without a timer.'
            : 'Does not count toward your score.';
        addChoice(card, 'retry', 'Practice this number again', explanation, () => {
            retryPending = true;
            start();
        });

        if (!advice.change) return;
        const reduceLength = advice.change === 'length';
        const label = reduceLength
            ? `Try ${digitCount - 1} ${digitCount === 2 ? 'digit' : 'digits'}`
            : speedStep
              ? 'Give me more time'
              : 'Turn off the timer';
        // Only this explicit choice changes difficulty. Next round keeps
        // the current settings and leaves the four-attempt cooldown in place.
        addChoice(card, 'ease', label, '', () =>
            chooseChallenge(() => {
                if (reduceLength) digitCount--;
                else if (speedStep > 0) speedStep--;
                else prefs.untimed = true;
            })
        );
    }

    // Settings can redraw the same feedback. Rendering must never award
    // mastery, append an answer to history or replay a chime.
    function renderCoaching(correct) {
        const completed = progress.complete && !retryRound;
        placeTraining(completed);
        const card = getElement('trainingCard');
        card.replaceChildren();
        card.classList.remove('completionCard');
        card.dataset.tipOnly = 'false';
        card.hidden = retryRound && correct;
        if (card.hidden) return;

        if (completed) {
            renderCompletionChoices(card);
        } else if (!correct) {
            renderPracticeChoices(card);
        } else {
            card.dataset.tipOnly = 'true';
            card.append(element('h3', 'Memory tip'), element('p', nextTip(sequence.length)));
        }
    }

    // ========================================================================
    // 07 / Analysis storage and common scoring utilities
    // Preserve all completed answers on the same browser origin. Never silently trim history.
    // Old records have no timestamp: migrate their identity, not their date or hour.
    // ========================================================================
    const HISTORY_STORAGE_KEY = 'dibeneditto.number-memory.analysis.v1';
    const REQUIRED_CSV_FIELDS = [
        'record_id',
        'completed_utc',
        'local_datetime',
        'timezone',
        'local_hour',
        'digit_count',
        'number_text',
        'answer_text',
        'color',
        'timer',
        'study_ms',
        'practice_type',
        'easy_patterns',
        'previous_number_text',
        'level',
        'digits_correct',
        'full_answer_correct',
    ];
    const CSV_FIELDS = [...REQUIRED_CSV_FIELDS, 'corrections'];
    let log = { rounds: [], total: 0, lastInsight: -5 };
    let historyStorageError = '';
    let historyUnsaved = false;
    let historyReadBlocked = false;

    function eligibleForCoaching(record) {
        return record.kind === 'standard' && !record.patterns;
    }

    function validDigits(value) {
        return typeof value === 'string' && value.length <= MAX_DIGITS && /^\d+$/.test(value);
    }

    function validLocalTimestamp(value) {
        return (
            typeof value === 'string' &&
            /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}[+-]\d{2}:[0-5]\d$/.test(
                value
            ) &&
            Number.isFinite(Date.parse(value))
        );
    }

    function legacyRecordId(record, index) {
        // Deterministic IDs make repeated exports/imports of the same legacy records safe.
        const text = JSON.stringify([
            record.s,
            record.a,
            record.mode,
            record.untimed,
            record.ms,
            record.prev,
            record.level,
            index,
        ]);
        let hash = 2166136261;
        for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
        return `legacy-${index}-${(hash >>> 0).toString(16)}`;
    }

    // Treat stored data and imported rows as untrusted input. Preserve leading zeros and
    // keep undated legacy answers out of hourly comparisons.
    function normalizeRecord(record, index = 0) {
        if (
            !record ||
            !validDigits(record.s) ||
            !validDigits(record.a) ||
            record.a.length !== record.s.length ||
            !['color', 'plain'].includes(record.mode) ||
            !Number.isFinite(record.ms) ||
            record.ms < 0
        )
            return null;
        const hasTime =
            validLocalTimestamp(record.local) &&
            typeof record.utc === 'string' &&
            Number.isFinite(Date.parse(record.utc)) &&
            Date.parse(record.utc) === Date.parse(record.local);
        return {
            id:
                typeof record.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(record.id)
                    ? record.id
                    : legacyRecordId(record, index),
            s: record.s,
            a: record.a,
            mode: record.mode,
            untimed: Boolean(record.untimed),
            ms: Math.round(record.ms),
            prev: validDigits(record.prev) ? record.prev : '',
            level:
                Number.isInteger(record.level) &&
                record.level >= 0 &&
                record.level <= LAST_STORED_LEVEL
                    ? record.level
                    : storedLevelFor(record.s.length),
            kind: ['standard', 'lesson', 'retry'].includes(record.kind) ? record.kind : 'standard',
            patterns: record.patterns === true,
            utc: hasTime ? new Date(record.utc).toISOString() : '',
            local: hasTime ? record.local : '',
            timezone:
                hasTime &&
                typeof record.timezone === 'string' &&
                /^[A-Za-z0-9_+\-/]{1,100}$/.test(record.timezone)
                    ? record.timezone
                    : '',
            hour: hasTime ? Number(record.local.slice(11, 13)) : null,
            // Old backups have unknown counts. Zero means no changes were made.
            corrections:
                Number.isSafeInteger(record.corrections) && record.corrections >= 0
                    ? record.corrections
                    : null,
        };
    }

    function readStoredHistory() {
        const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
        if (raw === null) return { rounds: [], total: 0, lastInsight: -5 };
        const saved = JSON.parse(raw);
        if (!saved || !Array.isArray(saved.rounds)) throw new Error('Invalid saved memory history');
        const rounds = saved.rounds.map(normalizeRecord).filter(Boolean);
        const unique = [...new Map(rounds.map((record) => [record.id, record])).values()];
        return {
            rounds: unique,
            total: Math.max(unique.filter(eligibleForCoaching).length, Number(saved.total) || 0),
            lastInsight: Number.isFinite(saved.lastInsight) ? saved.lastInsight : -5,
        };
    }
    try {
        log = readStoredHistory();
    } catch {
        historyReadBlocked = true;
        historyStorageError =
            'Saved history could not be read. New answers can be exported, but existing browser data will not be overwritten.';
    }

    function updateHistoryStorageStatus() {
        const status = getElement('historyStorageStatus');
        const unknown = log.rounds.filter((record) => record.hour === null).length;
        status.dataset.error = String(Boolean(historyStorageError));
        status.textContent = `${log.rounds.length} recorded answers${unknown ? ` · ${unknown} without a recorded time` : ''}. ${historyStorageError || 'Saved on this browser.'}`;
        getElement('exportHistory').disabled = !log.rounds.length;
        if (historyStorageError) {
            const notice = getElement('historySaveWarning');
            notice.hidden = false;
            notice.textContent =
                historyStorageError + ' Open Settings → Memory analysis to export a backup.';
        } else getElement('historySaveWarning').hidden = true;
    }

    function refreshStoredHistory() {
        // Refresh before writes so sequential activity in different tabs does not replace older answers.
        if (historyReadBlocked) return;
        try {
            const stored = readStoredHistory();
            if (historyUnsaved) {
                const merged = new Map(stored.rounds.map((record) => [record.id, record]));
                for (const record of log.rounds) merged.set(record.id, record);
                log = {
                    rounds: [...merged.values()],
                    total: Math.max(
                        stored.total,
                        log.total,
                        [...merged.values()].filter(eligibleForCoaching).length
                    ),
                    lastInsight: Math.max(stored.lastInsight, log.lastInsight),
                };
            } else log = stored;
        } catch {
            historyReadBlocked = true;
            historyStorageError =
                'Saved history could not be read. Export your available answers before closing.';
        }
    }

    function saveLog() {
        if (historyReadBlocked) {
            historyUnsaved = true;
            updateHistoryStorageStatus();
            return false;
        }
        try {
            localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(log));
            historyStorageError = '';
            historyUnsaved = false;
            updateHistoryStorageStatus();
            return true;
        } catch {
            historyUnsaved = true;
            historyStorageError =
                'Browser storage is full or unavailable. New answers are not saved permanently; export a CSV before closing.';
            updateHistoryStorageStatus();
            return false;
        }
    }

    // Capture local wall time and UTC together at submission. The original local hour
    // remains useful even if the player later changes time zones.
    function roundTimestamp(date = new Date()) {
        // Keep both UTC and the original local wall-clock time, including the offset at capture.
        const two = (number) => String(number).padStart(2, '0');
        const offsetMinutes = -date.getTimezoneOffset();
        const offset = `${offsetMinutes < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offsetMinutes) / 60))}:${two(Math.abs(offsetMinutes) % 60)}`;
        const local = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}${offset}`;
        let timezone = '';
        try {
            timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
        } catch {}
        return { utc: date.toISOString(), local, timezone, hour: date.getHours() };
    }

    // Each answer needs an independent local key so importing a backup twice cannot
    // inflate results. These keys are never shared between answers or sent to a server.
    function newRecordId() {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
            return crypto.randomUUID();
        return `round-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    }

    const countRight = (s, a) => Array.from(s).filter((d, i) => d === a[i]).length;
    const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '—');
    const mode = () => (prefs.color ? 'color' : 'plain');
    const recordMode = () => mode() + (prefs.untimed ? 'Untimed' : '');

    // ========================================================================
    // 08 / Interface state and statistics
    // Keep the DOM, accessibility labels and current preferences synchronized.
    // ========================================================================
    // Both wordmarks use the same palette as the keypad. Render one word at
    // a time so narrow phone layouts can still break at normal word spaces.
    // The accessible label keeps the complete name together for screen readers.
    function buildWordmarks() {
        for (const title of document.querySelectorAll('.wordmark')) {
            const name = title.textContent.trim();
            title.setAttribute('aria-label', name);
            const letters = document.createElement('span');
            letters.setAttribute('aria-hidden', 'true');

            for (const word of name.split(' ')) {
                if (letters.childNodes.length) letters.append(' ');
                const group = document.createElement('span');
                group.className = 'brandWord';
                for (const character of word) {
                    // A starts at 1. J and T wrap to zero.
                    const position = character.toUpperCase().charCodeAt(0) - 64;
                    const letter = document.createElement('span');
                    letter.textContent = character;
                    letter.style.setProperty('--letter-color', palette[position % 10]);
                    group.append(letter);
                }
                letters.append(group);
            }
            title.replaceChildren(letters);
        }
    }

    function updateToggles() {
        // Color preferences apply to the game and both live titles. Browser and
        // installation icons stay fixed in the document head and app manifest.
        document.documentElement.dataset.color = String(prefs.color);
        document.querySelector('meta[name="theme-color"]').content = prefs.color
            ? '#101820'
            : '#171717';
        arena.dataset.tips = String(prefs.tips);
        // Use the visible text as the accessible name. Derive that text and
        // the pressed state together, including the inverted timer preference.
        for (const [id, label, enabled] of [
            ['sound', 'Sound', prefs.sound],
            ['color', 'Color', prefs.color],
            ['insights', 'Memory insights', prefs.insights],
            ['tips', 'Memory tips', prefs.tips],
            ['shortcuts', 'Keyboard shortcuts', prefs.shortcuts],
            ['autoSubmit', 'Auto-submit', prefs.autoSubmit],
            ['untimed', 'Timer', !prefs.untimed],
            ['patterns', 'Easy patterns', training.patterns],
            ['celebrations', 'Fireworks', training.celebrations],
        ]) {
            const button = getElement(id);
            button.setAttribute('aria-pressed', String(enabled));
            button.querySelector('span').textContent = label + (enabled ? ' on' : ' off');
        }

        // Preserve the conditions under which the current number was shown.
        const answering = phase === 'study' || phase === 'recall';
        for (const id of ['color', 'untimed', 'patterns']) getElement(id).disabled = answering;
        getElement('testSound').disabled = !prefs.sound;
    }

    // A new example is drawn just after the toolbar refreshes. Use the
    // visible phase as well as the flag so the first label is accurate.
    function isWarmup() {
        if (phase === 'feedback') return lastWasWarmup;
        return !prefs.untimed && (phase === 'ready' || phase === 'lesson' || guidedRound);
    }

    function roundLabel() {
        const rounds = sessionScore.rounds;
        if (phase === 'finished') return `${rounds} rounds completed`;
        if (retryRound) return 'Extra practice · Not scored';
        if (isWarmup()) return 'Warm-up · Not scored';
        if (phase === 'feedback') return `Round ${rounds} complete · Next: ${digitCount} digits`;
        return `Round ${rounds + 1} · ${prefs.untimed ? 'At your pace' : 'With timer'}`;
    }

    function masteryLabel() {
        if (retryRound) return 'Extra practice';
        if (isWarmup()) return 'Warm-up · No score';
        const time = prefs.untimed
            ? 'No\u00a0timer'
            : `${formatSeconds(studyDurationMs(digitCount, speedStep))} s`;
        const pattern = training.patterns ? ' · Patterns' : '';
        return `${progress.correctCount} / ${SET_GOAL} correct · ${time}${pattern}`;
    }

    function renderRecentResults() {
        const dots = getElement('history');
        dots.replaceChildren();
        getElement('setMarks').textContent = progress.marks
            .map((hit) => (hit ? '✓' : '×'))
            .join('');
        getElement('setNote').hidden = !expiredSuccess;
        for (const correct of progress.marks) {
            const dot = element('span', correct ? '✓' : '×', correct ? 'dot yes' : 'dot no');
            dot.setAttribute('role', 'img');
            dot.setAttribute('aria-label', correct ? 'Correct' : 'Missed');
            dots.append(dot);
        }
    }

    function refreshStats() {
        arena.dataset.color = String(prefs.color);
        getElement('statBest').parentElement.title = prefs.untimed
            ? 'Personal best without a timer'
            : 'Personal best with a timer';
        getElement('statStreak').textContent = streak;
        getElement('statBestStreak').textContent = bestStreak;
        getElement('streakBar').dataset.active = String(streak > 0);
        getElement('sessionStats').dataset.active = String(streak > 0);
        getElement('statLevel').textContent = digitCount;
        getElement('openDigits').setAttribute(
            'aria-label',
            `Change number of digits: ${digitCount}`
        );
        syncDigitPicker(digitCount);
        getElement('mastered').textContent = highestCompletedLength() || '—';
        getElement('masteryProgress').textContent = masteryLabel();
        if (getElement('trainingProgress').open) renderProgress();
        getElement('statBest').textContent = prefs.best[recordMode()] || '—';
        getElement('statAccuracy').textContent = pct(sessionScore.correct, sessionScore.rounds);
        getElement('roundLabel').textContent = roundLabel();
        renderRecentResults();
        updateToggles();
    }

    // Audio lifecycle: a backgrounded iOS context can claim to be running
    // even when its output has died. Retire it and rebuild on a trusted gesture.

    // ========================================================================
    // 09 / Audio context lifecycle — preserve iOS recovery
    // A context may report running after backgrounding while no longer producing audio. Rebuild on the next trusted activation.
    // ========================================================================
    let audioResume = null,
        audioStale = false,
        audioSample = null;

    // After a device lock the audio context may appear active while remaining silent.
    // Release it here so the next user gesture can build a fresh audio graph.
    function retireAudio() {
        const old = audio,
            output = master;
        audio = null;
        master = null;
        audioResume = null;
        audioStale = false;
        audioSample = null;
        for (const { o, g } of playing) {
            try {
                o.stop();
            } catch {}
            try {
                o.disconnect();
                g.disconnect();
            } catch {}
        }
        playing = [];
        if (output) {
            try {
                output.disconnect();
            } catch {}
        }
        if (old && old.state !== 'closed') {
            try {
                Promise.resolve(old.close()).catch(() => {});
            } catch {}
        }
    }

    function interruptAudio() {
        stopChime();
        retireAudio();
    }

    function unlock() {
        if (!prefs.sound || document.hidden) return Promise.resolve(false);
        try {
            const C = window.AudioContext || window.webkitAudioContext;
            if (!C) return Promise.resolve(false);
            if (audio && (audioStale || audio.state === 'closed')) retireAudio();
            if (!audio) {
                const ctx = new C();
                audio = ctx;
                master = ctx.createGain();
                master.gain.value = 0.5;
                master.connect(ctx.destination);
                ctx.addEventListener('statechange', () => {
                    if (ctx === audio && ctx.state === 'interrupted') audioStale = true;
                });
            }
            const ctx = audio;
            if (audioResume) return audioResume;
            if (ctx.state === 'running') return Promise.resolve(true);
            // Keep the resume call inside the activation event. A stuck promise must
            // not block all subsequent attempts to unlock the audio engine.
            let timer;
            const attempt = Promise.resolve(ctx.resume()).then(
                () => ctx.state === 'running',
                () => false
            );
            const deadline = new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), 850);
            });
            audioResume = Promise.race([attempt, deadline]).then((ok) => {
                clearTimeout(timer);
                if (ctx !== audio) return false;
                audioResume = null;
                if (!ok) audioStale = true;
                return ok && !document.hidden;
            });
            return audioResume;
        } catch {
            audioStale = true;
            return Promise.resolve(false);
        }
    }

    function primeAudio(e) {
        if (!e.isTrusted || !prefs.sound || document.hidden || e.target?.closest?.('#testSound'))
            return;
        // Detect a frozen rendering clock as an extra fallback for missed lifecycle events.
        if (audio?.state === 'running') {
            const now = performance.now(),
                t = audio.currentTime;
            if (audioSample && now - audioSample.wall > 500 && t - audioSample.clock < 0.001)
                audioStale = true;
            audioSample = {
                wall: now,
                clock: t,
            };
        }
        if (!audio || audioStale || audio.state !== 'running') unlock();
    }

    // Touch activation occurs on release, not pointerdown, in WebKit.
    document.addEventListener('pointerup', primeAudio, true);
    document.addEventListener('click', primeAudio, true);
    document.addEventListener('keydown', primeAudio, true);
    window.addEventListener('pagehide', interruptAudio);
    window.addEventListener('pageshow', (e) => {
        if (e.persisted) interruptAudio();
    });

    // ========================================================================
    // 10 / Audio reward composition and playback
    // Ordinary recall, mastery and farewell use distinct reward plans; the approved instrument synthesis is shared.
    // ========================================================================
    const milestone = (n) => n === 3 || (n >= 5 && n % 5 === 0);
    // Original major-key mallet/bell motifs. Digit rewards are independent of streaks.
    const rewardTier = (digits) =>
        digits >= 18
            ? 6
            : digits >= 15
              ? 5
              : digits >= 12
                ? 4
                : digits >= 10
                  ? 3
                  : digits >= 8
                    ? 2
                    : digits >= 5
                      ? 1
                      : 0;
    function chimePlan(n = 1, record = false, digits = 3, incorrect = false, completed = false) {
        const notes = [];
        const add = (semi, at, amp = 0.14, dur = 0.25, timbre = 'bell') =>
            notes.push({
                f: 349.2282 * Math.pow(2, semi / 12),
                at,
                amp,
                dur,
                timbre,
            });
        if (incorrect) {
            add(4, 0, 0.09, 0.2, 'soft');
            add(0, 0.14, 0.085, 0.27, 'soft');
            return notes;
        }
        // Mastery has its own graduated fanfare, independent of streaks and records.
        // Add a melody note for every completed digit; expand harmony as the phrase grows.
        // The longer phrases broadly follow the increasing duration of the fireworks.
        // Keep the approved mallet timbre, master gain and audio lifecycle untouched.
        if (completed) {
            const length = Math.max(1, Math.min(18, Math.floor(digits) || 1));
            const pulse = 0.17,
                count = length + 3;
            const phrases = [
                {
                    melody: [0, 4, 7, 12],
                    bass: -12,
                    harmony: 4,
                },
                {
                    melody: [9, 12, 17, 12],
                    bass: -7,
                    harmony: 5,
                },
                {
                    melody: [11, 14, 19, 14],
                    bass: -5,
                    harmony: 7,
                },
                {
                    melody: [12, 16, 19, 16],
                    bass: -12,
                    harmony: 4,
                },
                {
                    melody: [9, 12, 17, 16],
                    bass: -7,
                    harmony: 5,
                },
                {
                    melody: [14, 17, 19, 14],
                    bass: -5,
                    harmony: 7,
                },
            ];
            for (let i = 0; i < count; i++) {
                const phrase = phrases[Math.floor(i / 4)],
                    at = i * pulse;
                add(phrase.melody[i % 4], at, 0.12, 0.26);
                if (i % 4 === 0) {
                    add(phrase.bass, at, 0.048, 0.46, 'soft');
                    add(phrase.harmony, at + 0.045, 0.042, 0.37, 'soft');
                }
                if (i % 4 === 2 && i >= 4) add(phrase.harmony, at, 0.035, 0.29, 'soft');
            }
            // A dominant-to-tonic cadence supplies a clear, happy resolution at every level.
            const cadence = count * pulse;
            add(7, cadence, 0.105, 0.24);
            add(-5, cadence, 0.048, 0.36, 'soft');
            add(11, cadence + pulse, 0.115, 0.25);
            add(14, cadence + pulse, 0.055, 0.26);
            const resolve = cadence + 2 * pulse;
            const sustain = 0.57 + length * 0.009;
            add(12, resolve, 0.11, sustain);
            add(16, resolve, 0.075, sustain);
            add(19, resolve, 0.065, sustain);
            add(0, resolve, 0.05, sustain, 'soft');
            if (length >= 7) add(7, resolve + 0.025, 0.034, sustain, 'soft');
            if (length >= 13) add(-12, resolve, 0.045, sustain, 'soft');
            if (length === 18) {
                // Signature championship echo, with no extra loudness or piercing high notes.
                add(16, resolve + 0.22, 0.068, 0.46);
                add(19, resolve + 0.39, 0.075, 0.59);
                add(12, resolve + 0.39, 0.052, 0.59);
                add(0, resolve + 0.39, 0.038, 0.59, 'soft');
            }
            return notes;
        }
        const tier = rewardTier(digits),
            special = milestone(n);
        const motifs = [
            [0, 4, 7],
            [4, 7, 12],
            [0, 7, 12],
            [0, 4, 9],
            [2, 7, 12],
        ];
        const tiers = [
            [0, 4, 7],
            [0, 4, 7, 12],
            [0, 4, 7, 9, 12],
            [0, 4, 7, 12, 9, 12],
            [0, 4, 7, 9, 12, 16],
            [0, 4, 7, 12, 9, 12, 16],
            [0, 4, 7, 12, 9, 12, 16, 19],
        ];
        let melody =
            tier >= 2
                ? tiers[tier].slice()
                : special
                  ? [0, 4, 7, 12]
                  : tier === 1
                    ? [...motifs[(n - 1) % 5].slice(0, 2), 7, 12]
                    : motifs[(n - 1) % 5].slice();
        if (special && tier >= 2) melody.splice(2, 0, melody[1]);
        const interval = tier >= 4 ? 0.083 : 0.092;
        melody.forEach((v, i) => add(v, i * interval, 0.13, i === melody.length - 1 ? 0.38 : 0.23));
        const end = (melody.length - 1) * interval;
        if (special || tier >= 2) {
            add(0, end, 0.055, 0.39);
            add(4, end, 0.046, 0.36);
            add(7, end, 0.045, 0.36);
        }
        if (tier >= 4) add(-12, end, 0.045, 0.42, 'soft');
        if (record) {
            add(12, end + 0.13, 0.075, 0.28);
            add(16, end + 0.21, 0.062, 0.3);
        }
        return notes;
    }

    // A distinct, gentle farewell: slower and lower than the mastery fanfare.
    // Scale musical richness with the best recall, mastery and streak, not volume.
    function farewellPlan(score = {}) {
        const notes = [];
        const add = (semi, at, amp = 0.1, dur = 0.45, timbre = 'soft') =>
            notes.push({
                f: 349.2282 * Math.pow(2, semi / 12),
                at,
                amp,
                dur,
                timbre,
            });
        const best = Math.max(0, Math.min(18, Number(score.best) || 0));
        const mastered = Math.max(0, Math.min(18, Number(score.mastered) || 0));
        const streak = Math.max(0, Math.min(12, Number(score.bestStreak) || 0));
        const richness = Math.min(6, Math.floor((best + mastered * 0.6 + streak * 0.4) / 5));
        const pulse = 0.23;
        // A pleasant farewell is available even before a single round is completed.
        const melody = [4, 7, 12, ...[9, 7, 5, 4, 2, 7].slice(0, richness), 7, 4, 0];
        melody.forEach((semi, i) =>
            add(
                semi,
                i * pulse,
                0.1,
                i === melody.length - 1 ? 0.82 : 0.4,
                i === 2 ? 'bell' : 'soft'
            )
        );
        add(-12, 0, 0.042, 0.68);
        add(0, 0, 0.032, 0.58);
        if (richness >= 1) {
            add(-7, 3 * pulse, 0.042, 0.68);
            add(5, 3 * pulse + 0.04, 0.032, 0.52);
        }
        if (richness >= 3) {
            add(-5, 5 * pulse, 0.038, 0.66);
            add(7, 5 * pulse + 0.045, 0.032, 0.49);
        }
        const end = (melody.length - 1) * pulse;
        add(-5, end - pulse, 0.04, 0.4);
        // Soft tonic resolution, with a naturally decaying chord and no victory stinger.
        add(-12, end, 0.048, 0.91);
        add(4, end + 0.035, 0.042, 0.81);
        add(7, end + 0.06, 0.037, 0.8);
        if (richness >= 2) add(12, end + 0.085, 0.028, 0.78);
        if (richness >= 5) add(-5, end + 0.07, 0.025, 0.84);
        return notes;
    }

    let playing = [],
        chimeGeneration = 0;
    function stopChime() {
        chimeGeneration++;
        if (!audio) return;
        const now = audio.currentTime;
        for (const { o, g } of playing) {
            try {
                if (typeof g.gain.cancelAndHoldAtTime === 'function')
                    g.gain.cancelAndHoldAtTime(now);
                else {
                    g.gain.cancelScheduledValues(now);
                    g.gain.setValueAtTime(g.gain.value, now);
                }
                g.gain.linearRampToValueAtTime(0, now + 0.025);
            } catch {}
            try {
                o.stop(now + 0.03);
            } catch {}
        }
        playing = [];
    }

    function chime(
        n = 1,
        record = false,
        digits = 3,
        incorrect = false,
        completed = false,
        customPlan = null
    ) {
        if (!prefs.sound) return Promise.resolve(false);
        stopChime();
        const generation = chimeGeneration;
        const play = () => {
            if (
                generation !== chimeGeneration ||
                !prefs.sound ||
                !audio ||
                !master ||
                audio.state !== 'running'
            )
                return false;
            master.gain.value = 0.5;
            try {
                const t = audio.currentTime + 0.025;
                for (const { f, at, amp, dur, timbre } of customPlan ??
                    chimePlan(n, record, digits, incorrect, completed)) {
                    const start = t + at;
                    // Rounded fundamental plus quiet, fast-decaying overtones for a cheerful mallet timbre.
                    const partials =
                        timbre === 'soft'
                            ? [
                                  [1, 1, 1],
                                  [2, 0.08, 0.45],
                              ]
                            : [
                                  [1, 1, 1],
                                  [2, 0.23, 0.48],
                                  [3, 0.075, 0.3],
                              ];
                    for (const [ratio, weight, decay] of partials) {
                        const o = audio.createOscillator(),
                            g = audio.createGain(),
                            d = Math.max(0.055, dur * decay);
                        o.type = 'sine';
                        o.frequency.value = f * ratio;
                        g.gain.setValueAtTime(0, start);
                        g.gain.linearRampToValueAtTime(amp * weight, start + 0.012);
                        g.gain.exponentialRampToValueAtTime(0.0001, start + d);
                        g.gain.linearRampToValueAtTime(0, start + d + 0.025);
                        o.connect(g);
                        g.connect(master);
                        const voice = {
                            o,
                            g,
                        };
                        playing.push(voice);
                        o.start(start);
                        o.stop(start + d + 0.035);
                        o.onended = () => {
                            playing = playing.filter((v) => v !== voice);
                            o.disconnect();
                            g.disconnect();
                        };
                    }
                }
                return true;
            } catch {
                return false;
            }
        };
        if (audio?.state === 'running' && !audioStale && !document.hidden)
            return Promise.resolve(play());
        return unlock().then((ok) => ok && play());
    }

    // ========================================================================
    // 11 / Timer, display and game state transitions
    // Timer callbacks use a generation token to avoid applying stale events to a newer round.
    // ========================================================================
    function cancelTimer() {
        clearTimeout(timeout);
        cancelAnimationFrame(frame);
        token++;
        getElement('timer').hidden = true;
        getElement('timerFill').style.transform = 'scaleX(0)';
    }

    function drawDigits(value, placeholder = false) {
        const d = getElement('digits');
        d.style.setProperty(
            '--display-count',
            Math.max(1, digitCount, placeholder ? 0 : value.length)
        );
        d.replaceChildren();
        d.className = 'digits';
        if (placeholder) {
            d.className = 'digits placeholder';
            d.textContent = value;
            d.setAttribute('aria-label', 'No digits entered');
            return;
        }
        for (const c of value) {
            const span = document.createElement('span');
            span.className = 'digit';
            span.textContent = c;
            if (prefs.color && /^[0-9]$/.test(c)) {
                span.style.color = palette[Number(c)];
            }
            d.append(span);
        }
        d.setAttribute('aria-label', value.split('').join(' '));
    }

    function announce(text) {
        (getElement('gameSettings').open
            ? getElement('settingsStatus')
            : getElement('announcement')
        ).textContent = text;
    }

    // Keep the arena's clickable states in sync with the phases that the
    // round controller accepts. Recall takes keypad input exclusively.
    function canStartRound() {
        return ['ready', 'feedback', 'paused', 'lesson'].includes(phase);
    }

    function showingNumber() {
        return ['ready', 'lesson', 'study'].includes(phase);
    }

    // Render one phase at a time. Button visibility and data attributes drive the
    // responsive CSS and must agree with the active input handlers.
    function show({
        tag,
        title,
        detail,
        button,
        keys = false,
        peek = false,
        review = false,
        count = false,
    }) {
        const feedback = phase === 'feedback';
        const incorrect = feedback && review;
        const celebrating = feedback && progress.complete && !retryRound;
        const complete = celebrating && !review && sequence.length === MAX_DIGITS;
        arena.dataset.phase = phase;
        arena.dataset.incorrect = String(incorrect);
        arena.dataset.celebrate = String(celebrating);
        arena.dataset.complete = String(complete);
        arena.dataset.continue = String(canStartRound());

        const display = getElement('display');
        display.hidden = incorrect || complete;
        const actionAnchor = showingNumber() ? display : getElement('actionHome');
        actionAnchor.after(getElement('action'));
        if (!feedback) {
            getElement('partial').hidden = true;
            getElement('coach').hidden = true;
            getElement('trainingCard').hidden = true;
        }
        getElement('phase').textContent = tag;
        getElement('stageTitle').textContent = title;
        getElement('detail').textContent = detail;
        getElement('action').textContent = button || '';
        getElement('action').hidden = !button;
        getElement('action').disabled = false;
        getElement('keypad').hidden = !keys;
        getElement('skip').hidden = !peek;
        getElement('checkAnswer').hidden = true;
        getElement('review').hidden = !review;
        getElement('answerCount').hidden = !count;
        refreshStats();
    }

    // A new session, a different length and Finish all leave the current
    // challenge. Stop its asynchronous work before changing the play surface.
    function stopRoundEffects() {
        cancelTimer();
        stopChime();
        stopFireworks();
    }

    function prepareLength(digits) {
        stopRoundEffects();
        digitCount = digits;
        speedStep = 0;
        loadChallengeProgress();
        retryRound = false;
        retryPending = false;
        guidedRound = false;
        pendingLesson = true;
        lessonExamplePending = false;
        sequence = '';
        answer = '';
        priorCompleted = '';
        getElement('phase').style.color = '';
        getElement('review').replaceChildren();
        if (prefs.startDigits !== digitCount) savePreferences();
    }

    function reset() {
        resetSessionScore();
        getElement('openDigits').disabled = false;
        clearSessionProgress();
        bestStreak = 0;
        prepareLength(DEFAULT_DIGITS);
        phase = 'ready';
        show({
            tag: 'Take your time',
            title: 'Remember this number',
            detail: 'Take as much time as you need for this first example.',
            button: 'I’m ready',
        });
        showLesson(digitCount);
        announce(`Ready to practice ${digitCount} digits. The first example has no timer.`);
    }

    // ========================================================================
    // 12 / Fresh sequence generation
    // Standard numbers differ in EVERY position from the last three generated
    // numbers of the same length. This prevents recurring positional anchors
    // (for example, 859, 823, 817), not just repeated two-digit groups.
    // Intentional peeks and practice retries reuse the original number.
    // ========================================================================
    const recentSequencesByLength = new Map();
    const sequenceDigits = '0123456789';
    const RECENT_SEQUENCE_LIMIT = 3;

    function allowedSequenceDigits(prefix) {
        const position = prefix.length;
        const previousDigit = prefix[position - 1];
        const previousPreviousDigit = prefix[position - 2];

        return [...sequenceDigits].filter((digit) => {
            // Adjacent repetitions and three-digit ascending/descending runs
            // belong in Easy patterns, not Standard numbers.
            if (digit === previousDigit) return false;
            if (position >= 2) {
                const previousStep = Number(previousDigit) - Number(previousPreviousDigit);
                const nextStep = Number(digit) - Number(previousDigit);
                if (Math.abs(previousStep) === 1 && nextStep === previousStep) return false;
            }
            return true;
        });
    }

    function pickSequenceDigit(allowed) {
        return allowed[Math.floor(Math.random() * allowed.length)];
    }

    // Filter before picking rather than generating and rejecting whole numbers.
    // At most four historical digits and two local exclusions are possible at
    // any position, leaving at least four choices. No unbounded retry is needed.
    function makeStandardSequence(length, recent) {
        const previousNumbers = [...recent];
        if (lastSequence.length === length && !previousNumbers.includes(lastSequence))
            previousNumbers.push(lastSequence);

        let result = '';
        while (result.length < length) {
            const position = result.length;
            const allowed = allowedSequenceDigits(result).filter((digit) =>
                previousNumbers.every((previous) => previous[position] !== digit)
            );
            result += pickSequenceDigit(allowed);
        }
        return result;
    }

    function makeEasySequence(length, opening) {
        const valid = (candidate) =>
            candidate !== lastSequence && (!opening || !candidate.includes('666'));
        for (let attempt = 0; attempt < 128; attempt++) {
            let candidate = '';
            while (candidate.length < length) {
                const digit = pickSequenceDigit(sequenceDigits);
                const count = 2 + Math.floor(Math.random() * 2);
                candidate += digit.repeat(count);
            }
            candidate = candidate.slice(0, length);
            if (valid(candidate)) return candidate;
        }
        // Bounded fallback preserves easy repeating groups and opening filter.
        return [...sequenceDigits].map((digit) => digit.repeat(length)).find(valid);
    }

    function makeSequence(length, opening = false) {
        const recent = recentSequencesByLength.get(length) || [];
        const easy = training.patterns && length >= 2;
        // Standard mode already excludes 666 because adjacent repeats are forbidden.
        const result = easy
            ? makeEasySequence(length, opening)
            : makeStandardSequence(length, recent);
        lastSequence = result;
        recentSequencesByLength.set(length, [...recent, result].slice(-RECENT_SEQUENCE_LIMIT));
        return result;
    }

    // ========================================================================
    // 13 / Study, recall and answer entry
    // A guided example or retry is untimed. The complete answer is checked automatically.
    // ========================================================================
    function start() {
        if (!canStartRound()) return;
        beginSetIfNeeded();
        getElement('phase').style.color = '';
        stopFireworks();
        unlock();
        stopChime();
        cancelTimer();
        const durationMs = studyDurationMs(digitCount, speedStep);
        const demo = lessonExamplePending;
        lessonExamplePending = false;
        guidedRound = demo;
        retryRound = retryPending;
        retryPending = false;
        if (demo) {
            sequence = lessonSequence;
            lastSequence = sequence;
            learnedTechnique(digitCount);
            pendingLesson = false;
        } else if (!retryRound) sequence = makeSequence(digitCount);
        answer = '';
        phase = 'study';
        getElement('review').replaceChildren();
        drawDigits(sequence);
        show({
            tag: demo ? 'Practice example' : 'Memorize',
            title: 'Remember this number',
            detail: isUntimedRound()
                ? `${sequence.length} digits · Tap I’m ready`
                : `${digitCount} digit${digitCount === 1 ? '' : 's'} · ${formatSeconds(durationMs)} seconds · Tap I’m ready`,
            button: 'I’m ready',
        });
        getElement('action').focus({
            preventScroll: true,
        });
        announce(
            'Memorize: ' +
                sequence.split('').join(' ') +
                (isUntimedRound() ? '. Tap I’m ready.' : '')
        );
        studyStarted = demo ? lessonShownAt : performance.now();
        if (pendingLesson && !retryRound) {
            learnedTechnique(sequence.length);
            pendingLesson = false;
        }
        showStudyTip(sequence.length);
        if (!isUntimedRound()) startStudyTimer(durationMs);
    }

    // The frame callback draws the countdown. The timeout is a fallback for
    // throttled animation frames. Both check the same generation before recall.
    function startStudyTimer(durationMs) {
        getElement('timer').hidden = false;
        const id = token,
            end = studyStarted + durationMs;
        function tick(now) {
            if (token !== id || phase !== 'study') return;
            const remaining = Math.max(0, (end - now) / durationMs);
            getElement('timerFill').style.transform = `scaleX(${remaining})`;
            if (remaining > 0) frame = requestAnimationFrame(tick);
            else recall();
        }
        getElement('timerFill').style.transform = 'scaleX(1)';
        frame = requestAnimationFrame(tick);
        timeout = setTimeout(() => {
            if (token === id && phase === 'study') recall();
        }, durationMs);
    }

    const peekLabels = [
        'Oops, I wasn’t ready!',
        'Just kidding! Let me peek again.',
        'Let me look again.',
        'Hint, please!',
        'One more look, please.',
        'Give me another moment.',
        'Not quite ready yet.',
        'Let me refresh my memory.',
        'Can I peek again?',
        'I need another look.',
        'A little more study time, please.',
        'Let me try that again.',
        'Wait, what was it again?',
        'Back for a quick peek.',
        'Let me check those digits.',
        'Another chance to memorize.',
        'Let me practice it once more.',
        'I could use a refresher.',
    ];
    let peekCursor = 0;
    function nextPeekLabel() {
        return peekLabels[peekCursor++ % peekLabels.length];
    }

    function peekAgain() {
        if (phase !== 'recall') return;
        // Restudy the same sequence without counting a miss, interrupting the streak,
        // or awarding mastery for a familiar sequence. All restudy is untimed.
        retryPending = true;
        phase = 'feedback';
        start();
        announce(
            'Take another look: ' +
                sequence.split('').join(' ') +
                '. This is extra practice. Your streak and progress stay the same.'
        );
    }

    // Reserve the complete answer before showing the keypad. Use tabular
    // zeros with the same sizing and gaps as ordinary digits. The sizing
    // row never contains the answer and is excluded from accessibility APIs.
    function reserveAnswerSpace(length) {
        const space = getElement('answerSpace');
        space.style.setProperty('--display-count', length);
        if (space.childElementCount === length) return;

        space.replaceChildren();
        for (let index = 0; index < length; index++) {
            space.append(element('span', '0', 'digit'));
        }
    }

    // Dialogs and hidden pages both suspend study. Keep an intentional
    // example or practice number, but replace an interrupted scored number.
    // A trip away from the page also breaks the previous-number comparison.
    function pauseStudy({ leavingPage = false } = {}) {
        if (phase !== 'study') return;
        cancelTimer();
        phase = 'paused';
        if (guidedRound) lessonExamplePending = true;
        else if (retryRound) retryPending = true;
        else sequence = '';
        if (leavingPage) priorCompleted = '';
        drawDigits('—', true);
        show({
            tag: 'Paused',
            title: 'Ready when you are',
            detail: 'Your game is paused. Continue when you’re ready.',
            button: 'Continue playing',
        });
        announce(
            leavingPage && retryRound
                ? 'Game paused. Continue to see your practice number again.'
                : 'Game paused. Continue when you’re ready.'
        );
    }

    function recall() {
        if (phase !== 'study') return;
        viewedMs = Math.max(
            0,
            isUntimedRound()
                ? performance.now() - studyStarted
                : Math.min(studyDurationMs(digitCount, speedStep), performance.now() - studyStarted)
        );
        cancelTimer();
        phase = 'recall';
        submitOnLastDigit = prefs.autoSubmit;
        corrections = 0;
        reserveAnswerSpace(sequence.length);
        answer = '';
        show({
            tag: 'Recall',
            title: 'What was the number?',
            detail: submitOnLastDigit
                ? 'Your last digit submits the answer.'
                : 'Enter the digits, then check your answer.',
            keys: true,
            peek: true,
            count: true,
        });
        getElement('skip').textContent = nextPeekLabel();
        getElement('skip').setAttribute(
            'aria-label',
            getElement('skip').textContent +
                ' See the same number again. Your progress stays the same.'
        );
        updateAnswer();
        announce('Enter the ' + sequence.length + ' digit number from memory.');
        getElement('stageTitle').focus({
            preventScroll: true,
        });
    }

    function updateAnswer() {
        drawDigits(answer || '—', !answer);
        const reviewing = answer.length === sequence.length && !submitOnLastDigit;
        getElement('checkAnswer').hidden = !reviewing;
        getElement('skip').hidden = reviewing;
        getElement('answerCount').textContent = `${answer.length} of ${sequence.length} digits`;
        document
            .querySelectorAll('.key[data-digit]')
            .forEach((b) => (b.disabled = answer.length >= sequence.length));
        getElement('clear').disabled = getElement('back').disabled = !answer;
    }

    function inputDigit(c) {
        if (phase === 'recall' && answer.length < sequence.length) {
            answer += c;
            updateAnswer();
            if (answer.length === sequence.length) {
                if (submitOnLastDigit) {
                    finishRound();
                    return;
                }
                // The focused native button handles Enter and Space. Keep
                // focus off the disabled digit key and avoid scrolling on touch.
                getElement('checkAnswer').focus({ preventScroll: true });
                announce(
                    'You entered ' +
                        answer.split('').join(' ') +
                        '. Review your digits or press Check answer.'
                );
            } else
                announce(
                    'Entered ' + c + '. ' + answer.length + ' of ' + sequence.length + ' digits.'
                );
        }
    }

    function backspace(all = false) {
        if (phase === 'recall' && answer.length) {
            // Count an edit action once, regardless of how many digits it
            // removes. Never store discarded digits or infer why they changed.
            corrections++;
            answer = all ? '' : answer.slice(0, -1);
            updateAnswer();
            announce(
                (all ? 'Answer cleared. ' : 'Last digit deleted. ') +
                    answer.length +
                    ' of ' +
                    sequence.length +
                    ' digits.'
            );
        }
    }

    function reviewRow(label, value, compare = false) {
        const row = document.createElement('div');
        row.className = 'reviewRow';
        const l = document.createElement('span');
        l.className = 'reviewLabel';
        l.textContent = label;
        row.append(l);
        const d = document.createElement('div');
        d.className = 'reviewDigits';
        for (let i = 0; i < sequence.length; i++) {
            const s = document.createElement('span');
            s.className =
                'reviewDigit' + (compare ? (value[i] === sequence[i] ? ' right' : ' wrong') : '');
            s.textContent = value[i] ?? '–';
            if (prefs.color && /^[0-9]$/.test(value[i] || '')) {
                s.style.color = palette[Number(value[i])];
            }
            d.append(s);
        }
        d.setAttribute('role', 'img');
        d.setAttribute(
            'aria-label',
            label +
                ': ' +
                (value ? value.split('').join(' ') : 'No answer') +
                (compare
                    ? '. Incorrect positions: ' +
                      Array.from(sequence)
                          .map((c, i) => (value[i] !== c ? i + 1 : null))
                          .filter((i) => i !== null)
                          .join(', ')
                    : '')
        );
        row.append(d);
        return row;
    }

    // ========================================================================
    // 14 / Round scoring, feedback and adaptation
    // Capture the played challenge before difficulty adaptation. Familiar retries do not earn mastery or score credit.
    // ========================================================================

    // Snapshot the played conditions before rendering or offering a change.
    // Only the compact record enters history. Eligibility and personal-best
    // decisions apply to this submission, even if Settings is reopened later.
    function captureRound() {
        const completedAt = roundTimestamp();
        const record = {
            id: newRecordId(),
            ...completedAt,
            corrections,
            s: sequence,
            a: answer,
            mode: mode(),
            untimed: isUntimedRound(),
            ms: Math.round(viewedMs),
            prev: priorCompleted,
            level: storedLevelFor(digitCount),
            kind: retryRound ? 'retry' : guidedRound ? 'lesson' : 'standard',
            patterns: training.patterns,
        };
        const digits = sequence.length;
        const matched = countRight(sequence, answer);
        const classification = classifyAnswer(sequence, answer, matched);
        const correct = classification === 'perfect';
        const warmup = guidedRound && !prefs.untimed;
        const scored = !retryRound && !warmup;
        const bestCategory = recordMode();
        const newBest = scored && correct && !record.patterns && digits > prefs.best[bestCategory];

        return {
            record,
            digits,
            matched,
            classification,
            correct,
            warmup,
            scored,
            bestCategory,
            newBest,
        };
    }

    // Keep positional accuracy independent of the explanation. A swap
    // costs two positions but describes a single ordering mistake.
    function classifyAnswer(target, entered, matched) {
        const wrong = target.length - matched;
        if (!wrong) return 'perfect';
        if (wrong === 2) {
            const i = [...target].findIndex((digit, index) => digit !== entered[index]);
            if (target[i] === entered[i + 1] && target[i + 1] === entered[i]) return 'swap';
        }
        if (wrong === 1 && target.length >= 5) return 'near';
        return matched / target.length >= 0.6 ? 'partial' : 'major';
    }

    // Both windows discard the oldest entry only after exceeding capacity.
    // For the five-result set, dropping a true value explains a lost win.
    function appendRecent(entries, entry, limit) {
        entries.push(entry);
        if (entries.length > limit) return entries.shift();
    }

    function recordCompletion(key, localTimestamp) {
        // Legacy flags keep old titles. Dates use the original local day of
        // the winning answer, even if the set began before midnight.
        training.mastery[key] = true;
        const dates = (training.completionDates[key] ??= []);
        const today = localTimestamp.slice(0, 10);
        if (dates.length < MASTERY_DAYS && !dates.includes(today)) dates.push(today);
    }

    function targetedTip(recent, latest) {
        const close = (item) => item.classification === 'near' || item.classification === 'swap';
        if (!close(latest) || recent.filter(close).length < 2) return '';
        if (latest.classification === 'swap')
            return 'You had both digits. Try repeating that pair in order.';
        if (recent.filter((item) => item.missedEnd).length >= 2) {
            return 'Try saying the last two digits together before you answer.';
        }
        return 'Try repeating the number in short groups before you answer.';
    }

    // Decide from the sample alone. Returning one option prevents competing
    // prompts. A cooldown blocks difficulty offers but still allows tips.
    function chooseAdvice(sample, digits, untimed, waiting) {
        const latest = sample[sample.length - 1];
        if (latest.classification === 'perfect') return {};

        const recent = sample.slice(-3);
        const urgent =
            recent.length === 3 && recent.every((item) => item.classification === 'major');
        if (!urgent && sample.length < MIN_HELP_ROUNDS) return {};

        const tip = targetedTip(recent, latest);
        if (tip) return { tip };
        if (waiting) return {};

        // Use unrounded accuracy. At one digit there is no shorter length.
        const matched = sample.reduce((sum, item) => sum + item.matched, 0);
        const accuracy = matched / (sample.length * digits);
        const shorten = urgent ? untimed : accuracy < 0.65;
        if (shorten && digits > 1) return { change: 'length' };
        if (!untimed && (urgent || accuracy < 0.8)) return { change: 'time' };
        return {};
    }

    function updateHelp({ classification, matched, digits, record }) {
        const penultimate = digits - 2;
        appendRecent(
            helpResults,
            {
                classification,
                matched,
                missedEnd: digits >= 2 && record.s[penultimate] !== record.a[penultimate],
            },
            HELP_WINDOW
        );

        // Count the current attempt against a previous offer only. A newly
        // displayed offer starts its full wait on the following scored round.
        advice = chooseAdvice(helpResults, digits, record.untimed, progress.cooldown > 0);
        if (advice.change) progress.cooldown = MIN_HELP_ROUNDS;
        else if (progress.cooldown) progress.cooldown--;
    }

    function applyRoundScore(round) {
        lastWasWarmup = round.warmup;
        advice = {};
        if (!round.scored) {
            chime(round.correct ? Math.max(1, streak) : 1, false, round.digits, !round.correct);
            return;
        }

        streak = round.correct ? streak + 1 : 0;
        bestStreak = Math.max(bestStreak, streak);
        training.bestStreak = Math.max(training.bestStreak, streak);
        if (round.newBest) prefs.best[round.bestCategory] = round.digits;

        expiredSuccess = appendRecent(progress.marks, round.correct, SET_WINDOW) === true;
        if (progress.complete) {
            recordCompletion(progress.key, round.record.local);
            celebrate(round.digits);
        }
        updateHelp(round);
        trackSessionRound(round, progress.complete);
        if (round.correct) saveTraining();
        if (round.newBest) savePreferences();
        chime(Math.max(1, streak), round.newBest, round.digits, !round.correct, progress.complete);
    }

    // Keep the priority of messages explicit. In particular a third correct
    // answer at the maximum length takes precedence over any streak or record.
    function feedbackMessage(round) {
        const { correct, digits, matched, scored, newBest } = round;

        const next = 'Next round';
        const practiceDetail = retryRound ? 'Extra practice · no score' : 'Warm-up · no score';

        if (!correct) {
            // Encouragement also applies to short numbers. The coaching
            // classifier reserves near misses for lengths of five or more.
            const close = digits >= 3 && matched === digits - 1;
            return {
                tag: 'Keep learning',
                title: close ? 'So close!' : 'Keep going!',
                detail: !scored
                    ? practiceDetail
                    : round.classification === 'swap'
                      ? 'Two neighboring digits switched places.'
                      : '',
                button: next,
            };
        }
        if (!scored) {
            return {
                tag: 'Practice complete',
                title: 'Well remembered!',
                detail: practiceDetail,
                button: next,
            };
        }
        if (progress.complete && digits === MAX_DIGITS) {
            return {
                tag: 'Highest level reached',
                title: 'Mind Your Digits complete!',
                detail: masteryStatus(progress.key),
                button: 'Continue training',
            };
        }
        if (progress.complete) {
            return {
                tag: 'Goal reached',
                title: `${digits} ${digits === 1 ? 'digit' : 'digits'} complete!`,
                detail: masteryStatus(progress.key),
                button: 'Keep practicing',
            };
        }
        return {
            tag: newBest ? 'New personal best' : 'Correct',
            title: milestone(streak) ? `${streak} in a row!` : 'Well remembered!',
            detail: `${progress.correctCount} of ${SET_GOAL} correct answers.`,
            button: next,
        };
    }

    function renderAnswerReview() {
        getElement('review').replaceChildren(
            reviewRow('Correct', sequence),
            reviewRow('You entered', answer, true)
        );
    }

    function renderRoundResult(round, message) {
        phase = 'feedback';
        drawDigits(round.record.s);
        if (round.correct) getElement('review').replaceChildren();
        else renderAnswerReview();
        show({ ...message, review: !round.correct });

        getElement('partial').hidden = round.correct;
        if (!round.correct) {
            const percentage = pct(round.matched, round.digits);
            getElement('partialText').textContent =
                `${round.matched} of ${round.digits} digits correct · ${percentage}`;
            getElement('partialFill').style.width = percentage;
        }
        getElement('phase').style.color = round.correct ? 'var(--good)' : 'var(--warm)';
    }

    function updateRoundHistory({ record, correct }) {
        getElement('coach').hidden = true;
        recordRound(record);
        // Compare consecutive standard attempts only. A familiar number or
        // easy pattern would make any comparison with the previous one invalid.
        if (eligibleForCoaching(record)) {
            if (!correct && !advice.change && !advice.tip)
                maybeInsight(record.mode, record.untimed);
            priorCompleted = record.s;
        } else {
            priorCompleted = '';
        }
        if (getElement('analysis').open) renderAnalysis();
    }

    function announceRound(round, { tag, title, detail }) {
        const review = round.correct
            ? ''
            : `${round.matched} of ${round.digits} digits correct. Correct number: ${round.record.s.split('').join(' ')}.`;
        const insight = getElement('coach').hidden ? '' : 'A memory insight is available.';
        announce(`${tag}. ${title} ${detail} ${review} ${insight}`);

        const primary = document.querySelector('.completionCard:not([hidden]) .completionPrimary');
        (primary || getElement('action')).focus({ preventScroll: true });
    }

    // Every submission passes the same guard. Edits, peeks and incomplete
    // answers cannot award points or append trial results to saved history.
    function finishRound() {
        if (phase !== 'recall' || answer.length !== sequence.length) return;
        const round = captureRound();
        applyRoundScore(round);
        const message = feedbackMessage(round);
        renderRoundResult(round, message);
        updateRoundHistory(round);
        renderCoaching(round.correct);
        announceRound(round, message);
    }

    // ========================================================================
    // 15 / Historical memory analysis and personalized coaching
    // Observed error patterns are coaching heuristics, not clinical conclusions. Analysis compares positions and matched practice conditions.
    // ========================================================================
    function recordRound(record) {
        refreshStoredHistory();
        log.rounds.push(record);
        if (eligibleForCoaching(record)) log.total++;
        saveLog();
    }

    function opportunities(r) {
        const { s, a } = r;
        const n = s.length;
        let repeat = [],
            other = [],
            middle = [],
            edges = [],
            swap = 0,
            pairs = 0,
            prevHits = 0,
            prevExpected = 0,
            intrusions = 0;
        const substitutions = [];
        const previous = new Set(r.prev || '');
        const absent = [...'0123456789'].filter((d) => !s.includes(d));
        const oldAbsent = absent.filter((d) => previous.has(d));
        for (let i = 0; i < n; i++) {
            const wrong = s[i] !== a[i],
                earlier = s.slice(0, i).lastIndexOf(s[i]);
            const item = {
                wrong,
                i,
            };
            if (earlier >= 0 && i - earlier >= 3) repeat.push(item);
            else if (earlier < 0) other.push(item);
            if (n >= 6) {
                if (i >= Math.floor(n / 3) && i < n - Math.floor(n / 3)) middle.push(item);
                else edges.push(item);
            }
            if (wrong) {
                substitutions.push([s[i], a[i]]);
                if (previous.size && absent.includes(a[i])) {
                    intrusions++;
                    prevExpected += oldAbsent.length / absent.length;
                    if (previous.has(a[i])) prevHits++;
                }
            }
            if (i < n - 1 && s[i] !== s[i + 1]) {
                pairs++;
                if (a[i] === s[i + 1] && a[i + 1] === s[i]) swap++;
            }
        }
        return {
            repeat,
            other,
            middle,
            edges,
            swap,
            pairs,
            prevHits,
            prevExpected,
            intrusions,
            substitutions,
        };
    }

    const wrongCount = (a) => a.filter((x) => x.wrong).length;
    const sources = {
        repeat: 'https://pubmed.ncbi.nlm.nih.gov/9747528/',
        swap: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11783987/',
        middle: 'https://doi.org/10.3758/S13421-012-0212-6',
        prior: 'https://www.sciencedirect.com/science/article/pii/0001691878900410',
        confusion: 'https://www.sciencedirect.com/science/article/abs/pii/S0010945220303932',
        length: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC8908602/',
    };

    // Within-round controls share sequence length, actual exposure and color. Controls are not perfectly position matched.
    function contrasted(rows, feature, control) {
        let hits = 0,
            n = 0,
            expected = 0,
            controls = 0,
            rounds = 0;
        for (const x of rows) {
            const a = x.o[feature],
                b = x.o[control];
            if (!a.length || !b.length) continue;
            const e = wrongCount(a);
            hits += e;
            n += a.length;
            controls += b.length;
            expected += (a.length * wrongCount(b)) / b.length;
            if (e) rounds++;
        }
        return {
            hits,
            n,
            expected,
            controls,
            rounds,
            rate: n ? hits / n : 0,
            baseline: n ? expected / n : 0,
        };
    }

    const strong = (x) =>
        x.rounds >= 3 &&
        x.n >= 10 &&
        x.controls >= 10 &&
        x.rate >= x.baseline + 0.1 &&
        x.rate >= 1.5 * x.baseline;
    function summarize(rs) {
        const n = rs.reduce((v, r) => v + r.s.length, 0),
            right = rs.reduce((v, r) => v + countRight(r.s, r.a), 0);
        return {
            n,
            right,
            rounds: rs.length,
            full: rs.filter((r) => r.s === r.a).length,
        };
    }

    // Exposure per digit in 250-ms bands: approximate matching, not a randomized experiment.
    const exposure = (r) => Math.floor(r.ms / r.s.length / 250);
    function groups(rs, key) {
        const out = new Map();
        for (const r of rs) {
            const k = key(r);
            if (!out.has(k)) out.set(k, []);
            out.get(k).push(r);
        }
        return out;
    }

    function lengthContrast(rs) {
        let best = null;
        for (const [band, rows] of groups(rs, exposure)) {
            for (const [len, long] of groups(rows, (r) => r.s.length)) {
                if (len < 5 || long.length < 5) continue;
                const short = rows.filter((r) => r.s.length <= len - 2);
                if (short.length < 5) continue;
                const a = summarize(long),
                    b = summarize(short),
                    gap = b.right / b.n - a.right / a.n;
                const errors = long.filter((r) => r.s !== r.a).length;
                if (errors >= 3 && gap >= 0.15 && (!best || gap > best.gap))
                    best = {
                        len,
                        band,
                        a,
                        b,
                        gap,
                        errors,
                    };
            }
        }
        return best;
    }

    // Compare the second-to-last digit with other digits in the very same rounds.
    // Thresholds are conservative coaching heuristics, not a clinical or statistical test.
    function endPattern(rs) {
        if (rs.length < 20) return null;
        const long = rs.filter((r) => r.s.length >= 7);
        function measure(rows) {
            let misses = 0,
                last = 0,
                other = 0,
                total = 0;
            for (const r of rows) {
                const i = r.s.length - 2;
                misses += Number(r.s[i] !== r.a[i]);
                last += Number(r.s[i + 1] !== r.a[i + 1]);
                for (let j = 0; j < r.s.length; j++) {
                    if (j !== i) {
                        other += Number(r.s[j] !== r.a[j]);
                        total++;
                    }
                }
            }
            const n = rows.length;
            return {
                n,
                misses,
                last,
                other,
                total,
                rate: n ? misses / n : 0,
                baseline: total ? other / total : 0,
                lastRate: n ? last / n : 0,
            };
        }
        const elevated = (x) =>
            x.rate >= x.baseline + 0.15 &&
            x.rate >= 1.5 * x.baseline &&
            x.rate >= x.lastRate + 0.15;
        const strongEnd = (x) => x.n >= 10 && x.misses >= 4 && elevated(x);
        const byLength = [...groups(long, (r) => r.s.length)].map(([length, rows]) => ({
            length,
            rows,
            ...measure(rows),
        }));
        const supporting = byLength.filter((x) => x.n >= 3 && x.misses >= 2 && elevated(x));
        // Require independent support at two lengths before calling it a cross-length pattern.
        const across = measure(supporting.flatMap((x) => x.rows));
        if (supporting.length >= 2 && strongEnd(across))
            return {
                ...across,
                lengths: supporting.map((x) => x.length).sort((a, b) => a - b),
            };
        const single = byLength
            .filter(strongEnd)
            .sort((a, b) => b.rate - b.baseline - (a.rate - a.baseline))[0];
        return single
            ? {
                  ...single,
                  lengths: [single.length],
              }
            : null;
    }

    function endAdvice(p) {
        const lengths = p.lengths.join(', ');
        return {
            id: 'penultimate',
            title: 'The second-to-last digit',
            evidence: `You missed the second-to-last digit in ${p.misses} of ${p.n} rounds with ${lengths} digits (${pct(p.misses, p.n)}), versus ${pct(p.other, p.total)} of the other digits. You missed the final digit in ${p.last} of those rounds.`,
            explain:
                'The last digit may be easier to remember than the one before it. This pattern does not tell us why.',
            tip: 'Remember the last two digits together. For example, think of 61 as sixty-one instead of six, one.',
        };
    }

    function endPositionHTML(rs) {
        const max = Math.max(0, ...rs.map((r) => r.s.length));
        return Array.from(
            {
                length: max,
            },
            (_, offset) => {
                const eligible = rs.filter((r) => r.s.length > offset);
                const right = eligible.filter((r) => {
                    const i = r.s.length - 1 - offset;
                    return r.s[i] === r.a[i];
                }).length;
                return (
                    `<div class="posline endPos">` +
                    `<span>${offset === 0 ? 'Last' : offset === 1 ? '2nd last' : offset === 2 ? '3rd last' : offset + 1 + ' from end'}</span>` +
                    `<i style="width:${pct(right, eligible.length)}"></i>` +
                    `<span>${right}/${eligible.length} · ${pct(right, eligible.length)}</span></div>`
                );
            }
        ).join('');
    }

    function endLengthHTML(lengths) {
        return lengths
            .filter(([n]) => n >= 2)
            .map(([n, rows]) => {
                const second = rows.filter((r) => r.s[n - 2] === r.a[n - 2]).length,
                    last = rows.filter((r) => r.s[n - 1] === r.a[n - 1]).length;
                return (
                    `<tr>` +
                    `<td>${n}</td>` +
                    `<td>${rows.length}</td>` +
                    `<td>${second}/${rows.length} · ${pct(second, rows.length)}</td>` +
                    `<td>${last}/${rows.length} · ${pct(last, rows.length)}</td></tr>`
                );
            })
            .join('');
    }

    function endInsightHTML(rs) {
        const p = endPattern(rs.slice(-100));
        if (!p) return '';
        const c = endAdvice(p);
        return (
            `<div class="endInsight">` +
            `<h3>Your memory pattern</h3>` +
            `<p>${c.evidence}</p>` +
            `<p><strong>Try this:</strong> ${c.tip}</p>` +
            `<p class="muted">${c.explain}</p></div>`
        );
    }

    function candidates(rs) {
        const rows = rs.map((r) => ({
                r,
                o: opportunities(r),
            })),
            last = rows.at(-1);
        if (!last) return [];
        const out = [];
        const add = (id, title, evidence, explain, tip) =>
            out.push({
                id,
                title,
                evidence,
                explain,
                tip,
            });
        const end = endPattern(rs);
        if (end && end.lengths.includes(last.r.s.length) && last.r.s.at(-2) !== last.r.a.at(-2))
            out.push(endAdvice(end));
        const rep = contrasted(rows, 'repeat', 'other');
        if (strong(rep) && wrongCount(last.o.repeat))
            add(
                'repeat',
                'Trouble with repeated digits',
                `${rep.hits} of ${rep.n} repeated digits with a gap were incorrect (${pct(rep.hits, rep.n)}), compared with ${pct(rep.expected, rep.n)} based on mistakes on the first appearance of digits in those rounds. Errors appeared in ${rep.rounds} rounds.`,
                `This may be consistent with the Ranschburg effect: separated repetitions can sometimes be harder to recall, though repetition can also help. The position of the digit or a typing mistake may also matter.`,
                `Notice repeated digits and where they occur, or group them into a meaningful pattern.`
            );
        const mid = contrasted(rows, 'middle', 'edges');
        if (strong(mid) && wrongCount(last.o.middle))
            add(
                'middle',
                'Trouble with middle digits',
                `${mid.hits} of ${mid.n} middle positions were incorrect (${pct(mid.hits, mid.n)}), versus ${pct(mid.expected, mid.n)} at the outer-position error rate in the same rounds. Errors appeared in ${mid.rounds} rounds.`,
                `Serial-position effects can make some parts of a sequence easier to recall than others. We cannot tell exactly why from these results.`,
                `Give the middle digits an extra moment of attention.`
            );
        const sw = rows.reduce(
            (v, x) => ({
                hits: v.hits + x.o.swap,
                n: v.n + x.o.pairs,
                rounds: v.rounds + Number(x.o.swap > 0),
            }),
            {
                hits: 0,
                n: 0,
                rounds: 0,
            }
        );
        if (sw.rounds >= 3 && sw.n >= 15 && last.o.swap)
            add(
                'swap',
                'Digits switched places',
                `${sw.hits} swaps across ${sw.n} unequal neighboring pairs (${pct(sw.hits, sw.n)}), in ${sw.rounds} rounds.`,
                `This is called a serial-order error: you remember the digits but mix up their order. A typing mistake can look the same.`,
                `Try mentally grouping two or three digits and rehearsing their order.`
            );
        const pr = rows.reduce(
            (v, x) => ({
                hits: v.hits + x.o.prevHits,
                expected: v.expected + x.o.prevExpected,
                n: v.n + x.o.intrusions,
                rounds: v.rounds + Number(x.o.prevHits > 0),
            }),
            {
                hits: 0,
                expected: 0,
                n: 0,
                rounds: 0,
            }
        );
        if (
            pr.rounds >= 3 &&
            pr.n >= 10 &&
            pr.hits >= pr.expected + 3 &&
            pr.hits >= 1.5 * pr.expected &&
            last.o.prevHits
        )
            add(
                'prior',
                'Remembering the previous number',
                `${pr.hits} of ${pr.n} wrong digits came from the previous number but were absent from the current number, compared with an estimate of ${pr.expected.toFixed(1)} by chance. Observed in ${pr.rounds} rounds.`,
                `This could be consistent with proactive interference, where earlier information competes with new information. The expected number is only an estimate.`,
                `Take a short mental reset before studying the next number.`
            );
        const matrix = makeMatrix(rs);
        for (const [a, b] of last.o.substitutions) {
            const i = +a,
                j = +b,
                cell = matrix[i][j],
                total = matrix[i].reduce((x, y) => x + y, 0),
                err = total - matrix[i][i];
            const count = rows.filter((x) =>
                x.o.substitutions.some(([c, d]) => c === a && d === b)
            ).length;
            if (count >= 3 && total >= 10 && cell >= 3 && cell / err >= 0.4) {
                add(
                    'confusion',
                    'Mixing up the same digits',
                    `Expected ${a}, entered ${b}: ${cell} times in ${count} rounds, out of ${total} appearances of ${a} (${pct(cell, total)}).`,
                    `This could reflect visual or sound similarity, color associations, or keypad mistakes. The game cannot distinguish those possibilities.`,
                    `Try a distinct association for ${a} and ${b}, or try practicing with and without colors.`
                );
                break;
            }
        }
        const len = lengthContrast(rs);
        if (
            len &&
            last.r.s.length === len.len &&
            exposure(last.r) === len.band &&
            last.r.s !== last.r.a
        )
            add(
                'length',
                'Longer numbers are harder',
                `At similar viewing time per digit, ${len.len}-digit sequences had ${pct(len.a.right, len.a.n)} digit accuracy (${len.a.rounds} rounds), compared with ${pct(len.b.right, len.b.n)} on shorter sequences (${len.b.rounds} rounds).`,
                `Longer sequences can increase memory demands, although practice and strategy also affect performance.`,
                `Try grouping the sequence into small chunks rather than memorizing each digit separately.`
            );
        return out;
    }

    function maybeInsight(m = mode(), untimed = prefs.untimed) {
        if (!prefs.insights || log.total - log.lastInsight < 5) return;
        const rs = log.rounds
            .filter((r) => eligibleForCoaching(r) && r.mode === m && Boolean(r.untimed) === untimed)
            .slice(-100);
        if (rs.length < 20) return;
        const c = candidates(rs)[0];
        if (!c) return;
        const el = getElement('coach');
        el.replaceChildren();
        const h = document.createElement('h3');
        h.textContent = 'Memory insight · ' + c.title;
        el.append(h);
        for (const text of [c.evidence, c.explain, 'Try this: ' + c.tip]) {
            const p = document.createElement('p');
            p.textContent = text;
            el.append(p);
        }
        if (sources[c.id]) {
            const a = document.createElement('a');
            a.href = sources[c.id];
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = 'Read the research ↗';
            el.append(a);
        }
        el.hidden = false;
        log.lastInsight = log.total;
        saveLog();
    }

    function makeMatrix(rs) {
        const m = Array.from(
            {
                length: 10,
            },
            () => Array(10).fill(0)
        );
        for (const r of rs) for (let i = 0; i < r.s.length; i++) m[+r.s[i]][+r.a[i]]++;
        return m;
    }

    function compareModes(rs) {
        let c = 0,
            p = 0,
            w = 0,
            matched = 0;
        for (const rows of groups(rs, (r) => r.s.length + ':' + exposure(r)).values()) {
            const a = summarize(rows.filter((r) => r.mode === 'color')),
                b = summarize(rows.filter((r) => r.mode === 'plain'));
            if (a.rounds < 3 || b.rounds < 3) continue;
            const weight = Math.min(a.n, b.n);
            c += (weight * a.right) / a.n;
            p += (weight * b.right) / b.n;
            w += weight;
            matched += Math.min(a.rounds, b.rounds);
        }
        return w
            ? `Comparing ${matched} similar rounds per setting: ${pct(c, w)} correct digits with color, ${pct(p, w)} without color. Number length and study time are similar. Practice order and memory tricks may affect these results.`
            : 'To compare colors fairly, play at least three rounds with and three without colors, using similar numbers of digits and study times.';
    }

    // Hourly analysis uses original wall-clock hours, not the timezone of the device importing a CSV.
    function hourLabel(hour) {
        const format = (h) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
        return `${format(hour)}–${format((hour + 1) % 24)}`;
    }

    function hourlyRows() {
        const length = getElement('hourLength').value;
        const practice = getElement('hourPractice').value;
        const selectedMode = getElement('analysisMode').value;
        const untimed = getElement('analysisTiming').value === 'untimed';
        return log.rounds.filter(
            (record) =>
                record.hour !== null &&
                record.mode === selectedMode &&
                record.untimed === untimed &&
                (length === 'all' || record.s.length === Number(length)) &&
                (practice === 'all' ||
                    (practice === 'standard' && eligibleForCoaching(record)) ||
                    (practice === 'easy' && record.patterns && record.kind === 'standard') ||
                    (practice === record.kind && practice !== 'standard'))
        );
    }

    // Count wrong answers and incorrect digits separately. A one-digit round has no
    // second-to-last position and cannot contribute to that denominator.
    function hourlyErrorSummary(records) {
        const summary = summarize(records);
        const penultimate = records.filter((record) => record.s.length >= 2);
        const penultimateErrors = penultimate.filter(
            (record) => record.s.at(-2) !== record.a.at(-2)
        ).length;
        const substitutions = new Map();
        for (const record of records) {
            for (let i = 0; i < record.s.length; i++) {
                if (record.s[i] === record.a[i]) continue;
                const key = `${record.s[i]} → ${record.a[i]}`;
                substitutions.set(key, (substitutions.get(key) || 0) + 1);
            }
        }
        const frequent = [...substitutions.entries()].sort(
            (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
        );
        return {
            ...summary,
            wrong: summary.n - summary.right,
            penultimateErrors,
            penultimateCount: penultimate.length,
            frequent,
        };
    }

    function renderHourlyAnalysis() {
        if (!getElement('hourlyAnalysis').open) return;
        const records = hourlyRows();
        const byHour = groups(records, (record) => record.hour);
        const rows = Array.from({ length: 24 }, (_, hour) => {
            const data = hourlyErrorSummary(byHour.get(hour) || []);
            return (
                `<tr>` +
                `<th scope="row">${hourLabel(hour)}</th>` +
                `<td>${data.rounds}</td>` +
                `<td>${pct(data.rounds - data.full, data.rounds)}</td>` +
                `<td>${pct(data.wrong, data.n)}</td>` +
                `<td>${pct(data.penultimateErrors, data.penultimateCount)}</td></tr>`
            );
        }).join('');
        const unknown = log.rounds.filter((record) => record.hour === null).length;
        getElement('hourlyBody').innerHTML =
            `<p class="muted">${records.length} matching answers with a recorded time.${unknown ? ` ${unknown} older answers have no time and are excluded.` : ''} A dash means no data.</p>` +
            `<div class="tableScroll hourlyTable" tabindex="0" role="region" aria-label="Hourly error rates">` +
            `<table>` +
            `<thead>` +
            `<tr>` +
            `<th>Local hour</th>` +
            `<th>Rounds</th>` +
            `<th>Wrong answers</th>` +
            `<th>Wrong digits</th>` +
            `<th>2nd last wrong</th></tr></thead>` +
            `<tbody>${rows}</tbody></table></div>`;
        const hour = Number(getElement('hourDetailSelect').value);
        const selected = byHour.get(hour) || [];
        const data = hourlyErrorSummary(selected);
        if (!selected.length) {
            getElement('hourDetailBody').innerHTML =
                '<p class="muted">No matching answers in this hour yet.</p>';
            return;
        }
        const maxLength = selected.reduce((max, record) => Math.max(max, record.s.length), 0);
        const positions = (fromEnd) =>
            Array.from({ length: maxLength }, (_, i) => {
                const eligible = selected.filter((record) => record.s.length > i);
                const errors = eligible.filter((record) =>
                    fromEnd
                        ? record.s.at(-i - 1) !== record.a.at(-i - 1)
                        : record.s[i] !== record.a[i]
                ).length;
                return `<tr><th scope="row">${i + 1}</th><td>${errors}/${eligible.length}</td><td>${pct(errors, eligible.length)}</td></tr>`;
            }).join('');
        getElement('hourDetailBody').innerHTML =
            `<h3>${hourLabel(hour)} · ${selected.length} answers</h3>` +
            `<p>${data.wrong}/${data.n} digits wrong · ${pct(data.wrong, data.n)}</p>` +
            `<h3>Most common mix-ups</h3>` +
            `<p>${
                data.frequent.length
                    ? data.frequent
                          .slice(0, 5)
                          .map(([pair, count]) => `${pair} (${count})`)
                          .join(' · ')
                    : 'No digit mix-ups yet.'
            }</p>` +
            `<h3>Errors by position from the start</h3>` +
            `<table>` +
            `<thead>` +
            `<tr>` +
            `<th>Position</th>` +
            `<th>Errors / chances</th>` +
            `<th>Rate</th></tr></thead>` +
            `<tbody>${positions(false)}</tbody></table>` +
            `<h3>Errors by position from the end</h3>` +
            `<table>` +
            `<thead>` +
            `<tr>` +
            `<th>Position from end</th>` +
            `<th>Errors / chances</th>` +
            `<th>Rate</th></tr></thead>` +
            `<tbody>${positions(true)}</tbody></table>`;
    }

    // CSV round-trip: prefix digit sequences to prevent spreadsheet auto-conversion.
    // The stored ID is the deduplication key; conflicting or malformed imports are rejected atomically.
    function csvCell(value) {
        return '"' + String(value ?? '').replace(/"/g, '""') + '"';
    }

    function historyToCSV(records) {
        const digitText = (value) => (value ? 'digits:' + value : '');
        const rows = records.map((record) => [
            record.id,
            record.utc,
            record.local,
            record.timezone,
            record.hour,
            record.s.length,
            digitText(record.s),
            digitText(record.a),
            record.mode,
            record.untimed ? 'off' : 'on',
            record.ms,
            record.kind,
            String(record.patterns),
            digitText(record.prev),
            record.level,
            countRight(record.s, record.a),
            String(record.s === record.a),
            record.corrections,
        ]);
        return (
            '\uFEFF' +
            [CSV_FIELDS, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') +
            '\r\n'
        );
    }

    function parseCSV(text) {
        text = text.replace(/^\uFEFF/, '');
        const rows = [];
        let row = [],
            field = '',
            quoted = false,
            closedQuote = false;
        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (quoted) {
                if (char === '"' && text[i + 1] === '"') {
                    field += '"';
                    i++;
                } else if (char === '"') {
                    quoted = false;
                    closedQuote = true;
                } else field += char;
            } else if (char === ',' || char === '\n' || char === '\r') {
                row.push(field);
                field = '';
                closedQuote = false;
                if (char !== ',') {
                    if (char === '\r' && text[i + 1] === '\n') i++;
                    if (row.some((value) => value !== '')) rows.push(row);
                    row = [];
                }
            } else if (char === '"' && !field && !closedQuote) quoted = true;
            else if (char === '"' || closedQuote) throw new Error('Invalid CSV quoting');
            else field += char;
        }
        if (quoted) throw new Error('Unclosed CSV quote');
        row.push(field);
        if (row.some((value) => value !== '')) rows.push(row);
        return rows;
    }

    function recordsFromCSV(text) {
        const rows = parseCSV(text);
        const header = rows.shift() || [];
        if (
            new Set(header).size !== header.length ||
            REQUIRED_CSV_FIELDS.some((field) => !header.includes(field))
        )
            throw new Error('Choose a Mind Your Digits history CSV export.');
        const readDigits = (text) => (text.startsWith('digits:') ? text.slice(7) : text);
        return rows.map((row, index) => {
            const invalid = () => {
                throw new Error(`Invalid data in CSV row ${index + 2}. Nothing was imported.`);
            };
            if (row.length !== header.length) invalid();
            const value = (name) => row[header.indexOf(name)];
            const expected = readDigits(value('number_text')),
                entered = readDigits(value('answer_text'));
            const previous = readDigits(value('previous_number_text'));
            const utc = value('completed_utc'),
                local = value('local_datetime'),
                timezone = value('timezone');
            const hour = value('local_hour');
            const edits = value('corrections') ?? '';
            if (edits && (!/^\d+$/.test(edits) || !Number.isSafeInteger(Number(edits)))) invalid();
            if (
                !/^[A-Za-z0-9_-]{1,100}$/.test(value('record_id')) ||
                !validDigits(expected) ||
                !validDigits(entered) ||
                expected.length !== entered.length ||
                Number(value('digit_count')) !== expected.length ||
                (previous && !validDigits(previous)) ||
                !['color', 'plain'].includes(value('color')) ||
                !['on', 'off'].includes(value('timer')) ||
                !/^\d+$/.test(value('study_ms')) ||
                !Number.isSafeInteger(Number(value('study_ms'))) ||
                !['standard', 'lesson', 'retry'].includes(value('practice_type')) ||
                !['true', 'false'].includes(value('easy_patterns')) ||
                !/^\d+$/.test(value('level')) ||
                Number(value('level')) > LAST_STORED_LEVEL ||
                String(countRight(expected, entered)) !== value('digits_correct') ||
                String(expected === entered) !== value('full_answer_correct')
            )
                invalid();
            if (utc || local || timezone || hour) {
                if (
                    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(utc) ||
                    !validLocalTimestamp(local) ||
                    Date.parse(utc) !== Date.parse(local) ||
                    hour !== String(Number(local.slice(11, 13))) ||
                    (timezone && !/^[A-Za-z0-9_+\-/]{1,100}$/.test(timezone))
                )
                    invalid();
            }
            const record = normalizeRecord({
                id: value('record_id'),
                corrections: edits === '' ? null : Number(edits),
                s: expected,
                a: entered,
                mode: value('color'),
                untimed: value('timer') === 'off',
                ms: Number(value('study_ms')),
                prev: previous,
                level: Number(value('level')),
                kind: value('practice_type'),
                patterns: value('easy_patterns') === 'true',
                utc,
                local,
                timezone,
            });
            if (!record) invalid();
            return record;
        });
    }

    function transferMessage(message, error = false) {
        const status = getElement('historyTransferStatus');
        status.textContent = message;
        status.dataset.error = String(error);
    }

    function exportHistory() {
        refreshStoredHistory();
        const blob = new Blob([historyToCSV(log.rounds)], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `mind-your-digits-history-${roundTimestamp().local.slice(0, 10)}.csv`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        transferMessage(`CSV prepared with ${log.rounds.length} answers.`);
    }

    // Validate the entire file before committing. Reject conflicting IDs and restore the
    // previous in-memory history if browser storage cannot accept the merge.
    async function importHistory(file) {
        if (!file) return;
        try {
            const incoming = recordsFromCSV(await file.text());
            refreshStoredHistory();
            const merged = new Map(log.rounds.map((record) => [record.id, record]));
            let added = 0,
                eligibleAdded = 0,
                duplicates = 0;
            for (const record of incoming) {
                if (merged.has(record.id)) {
                    // A round can exist in both an old and a newer export.
                    // Preserve known edit counts and reject conflicting known values.
                    const existing = merged.get(record.id);
                    const known = existing.corrections ?? record.corrections;
                    const combined = { ...existing, corrections: known };
                    if (
                        JSON.stringify(combined) !==
                        JSON.stringify({ ...record, corrections: record.corrections ?? known })
                    )
                        throw new Error(
                            'A record ID has different saved data. Nothing was imported.'
                        );
                    merged.set(record.id, combined);
                    duplicates++;
                } else {
                    merged.set(record.id, record);
                    added++;
                    if (eligibleForCoaching(record)) eligibleAdded++;
                }
            }
            const rounds = [...merged.values()];
            // Undated legacy records stay first; dated records sort chronologically.
            rounds.sort((a, b) => a.utc.localeCompare(b.utc));
            const oldLog = log;
            const oldUnsaved = historyUnsaved;
            log = { rounds, total: oldLog.total + eligibleAdded, lastInsight: oldLog.lastInsight };
            if (!saveLog()) {
                log = oldLog;
                historyUnsaved = oldUnsaved;
                updateHistoryStorageStatus();
                throw new Error(
                    'Browser storage could not save this import. Existing history was kept.'
                );
            }
            renderAnalysis();
            transferMessage(`Imported ${added} answers. Skipped ${duplicates} already saved.`);
        } catch (error) {
            transferMessage(error.message || 'Could not read this CSV.', true);
        }
    }

    function renderAnalysis() {
        updateHistoryStorageStatus();
        renderHourlyAnalysis();
        // Include lessons and retries here, separately from the filtered
        // standard-round accuracy tables. Do not assume an edit was a typo.
        const tracked = log.rounds.filter((record) => record.corrections != null);
        const edits = tracked.reduce((total, record) => total + record.corrections, 0);
        const edited = tracked.filter((record) => record.corrections > 0).length;
        getElement('correctionSummary').textContent = tracked.length
            ? `All modes · ${edits} ${edits === 1 ? 'correction' : 'corrections'} before submission. ${edited} of ${tracked.length} tracked answers edited.`
            : 'Correction counts will appear after your next answer.';
        const eligibleRounds = log.rounds.filter(
            (r) =>
                eligibleForCoaching(r) &&
                Boolean(r.untimed) === (getElement('analysisTiming').value === 'untimed')
        );
        const summaryPanel = getElement('analysisBody');
        const tableRows = ['color', 'plain']
            .map((m) => {
                const r = summarize(eligibleRounds.filter((x) => x.mode === m));
                return (
                    `<tr>` +
                    `<td>${m === 'color' ? 'Color' : 'No color'}</td>` +
                    `<td>${r.rounds}</td>` +
                    `<td>${pct(r.full, r.rounds)}</td>` +
                    `<td>${pct(r.right, r.n)}</td></tr>`
                );
            })
            .join('');
        const first = summarize(
                eligibleRounds.slice(0, Math.min(25, Math.floor(eligibleRounds.length / 2)))
            ),
            recent = summarize(
                eligibleRounds.slice(-Math.min(25, Math.floor(eligibleRounds.length / 2)))
            );
        summaryPanel.innerHTML =
            `<h3>Saved results · ${eligibleRounds.length} rounds</h3>` +
            `<table>` +
            `<thead>` +
            `<tr>` +
            `<th>Mode</th>` +
            `<th>Rounds</th>` +
            `<th>Full answers right</th>` +
            `<th>Digits right</th></tr></thead>` +
            `<tbody>${tableRows}</tbody></table>` +
            `<p class="muted">${compareModes(eligibleRounds)}</p>${eligibleRounds.length >= 50 ? `<p class="muted">First 25 vs latest 25 saved rounds: ${pct(first.right, first.n)} → ${pct(recent.right, recent.n)} digit accuracy. Difficulty and settings may differ.</p>` : ''}`;
        // The overview compares both color modes. Apply the selected mode
        // only to the detailed tables so the comparison stays meaningful.
        const filteredRounds = eligibleRounds.filter(
            (r) => r.mode === getElement('analysisMode').value
        );
        const confusionMatrix = makeMatrix(filteredRounds);
        const stats = summarize(filteredRounds);
        const roundsByLength = [...groups(filteredRounds, (r) => r.s.length)].sort(
            (a, b) => a[0] - b[0]
        );
        const longestLength = Math.max(0, ...roundsByLength.map((x) => x[0]));
        const positionsHTML = Array.from(
            {
                length: longestLength,
            },
            (_, i) => {
                const roundsAtPosition = filteredRounds.filter((r) => r.s.length > i),
                    right = roundsAtPosition.filter((r) => r.s[i] === r.a[i]).length;
                return (
                    `<div class="posline">` +
                    `<span>${i + 1}</span>` +
                    `<i style="width:${pct(right, roundsAtPosition.length)}"></i>` +
                    `<span>${right}/${roundsAtPosition.length} · ${pct(right, roundsAtPosition.length)}</span></div>`
                );
            }
        ).join('');
        const repeatComparison = contrasted(
            filteredRounds.map((r) => ({
                r,
                o: opportunities(r),
            })),
            'repeat',
            'other'
        );
        const lengthsHTML = roundsByLength
            .map(([n, rows]) => {
                const lengthSummary = summarize(rows),
                    ms = rows.reduce((v, r) => v + r.ms, 0) / rows.length;
                return `<tr><td>${n}</td><td>${lengthSummary.rounds}</td><td>${(ms / 1000).toFixed(1)} s</td><td>${pct(lengthSummary.right, lengthSummary.n)}</td></tr>`;
            })
            .join('');
        const matrixHTML = confusionMatrix
            .map(
                (row, i) =>
                    `<tr>` +
                    `<th scope="row">${i}</th>${row.map((n, j) => `<td class="${i === j ? 'diag' : n ? 'err' : ''}" title="Expected ${i}, entered ${j}: ${n}">${n}</td>`).join('')}</tr>`
            )
            .join('');
        getElement('analysisDetail').innerHTML = stats.rounds
            ? `<h3>Results by number length</h3>` +
              `<table>` +
              `<thead>` +
              `<tr>` +
              `<th>Digits</th>` +
              `<th>Rounds</th>` +
              `<th>Avg. study time</th>` +
              `<th>Accuracy</th></tr></thead>` +
              `<tbody>${lengthsHTML}</tbody></table>${prefs.insights ? endInsightHTML(filteredRounds) : ''}<h3>Digit positions from the start</h3>` +
              `<p class="muted">How often each position was correct, counting from the first digit.</p>${positionsHTML}<h3>Digit positions from the end</h3>` +
              `<p class="muted">Counting backward from the last digit. Each row uses all saved numbers long enough to include that position.</p>${endPositionHTML(filteredRounds)}${
                  roundsByLength.some(([n]) => n >= 2)
                      ? `<h3>Last two digits by number length</h3>` +
                        `<table>` +
                        `<thead>` +
                        `<tr>` +
                        `<th>Digits</th>` +
                        `<th>Rounds</th>` +
                        `<th>2nd last correct</th>` +
                        `<th>Last correct</th></tr></thead>` +
                        `<tbody>${endLengthHTML(roundsByLength)}</tbody></table>`
                      : ''
              }<h3>Repeated digits with a gap</h3>` +
              `<p>${repeatComparison.hits}/${repeatComparison.n} errors (${pct(repeatComparison.hits, repeatComparison.n)}) compared with ${pct(repeatComparison.expected, repeatComparison.n)} based on mistakes on the first appearance of digits in the same rounds. Digit positions may differ.</p>` +
              `<h3>Which digits get mixed up?</h3>` +
              `<p class="muted">Each row shows the correct digit. Each column shows what you entered. The shaded diagonal shows correct entries; the other cells show mistakes.</p>` +
              `<div class="tableScroll" tabindex="0" role="region" aria-label="Scrollable digit confusion matrix">` +
              `<table class="matrix" aria-label="Which digits get mixed up?: rows expected, columns entered">` +
              `<thead>` +
              `<tr>` +
              `<th>↓/→</th>${confusionMatrix.map((_, i) => `<th scope="col">${i}</th>`).join('')}</tr></thead>` +
              `<tbody>${matrixHTML}</tbody></table></div>`
            : '<p>No completed rounds with these settings yet.</p>';
    }

    // ========================================================================
    // 16 / Input controls and keyboard shortcuts
    // Touch and keyboard share the same gameplay actions.
    // ========================================================================
    const keypad = getElement('keypad');
    function key(label, fn, opts = {}) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'key' + (opts.utility ? ' utility' : '');
        b.textContent = label;
        if (opts.id) b.id = opts.id;
        if (opts.digit !== undefined) {
            b.dataset.digit = opts.digit;
            b.style.setProperty('--key-color', palette[opts.digit]);
        }
        if (opts.aria) b.setAttribute('aria-label', opts.aria);
        b.addEventListener('click', fn);
        keypad.append(b);
    }
    for (let n = 1; n <= 9; n++)
        key(String(n), () => inputDigit(String(n)), {
            digit: n,
        });
    key('Clear', () => backspace(true), {
        utility: true,
        id: 'clear',
    });
    key('0', () => inputDigit('0'), {
        digit: 0,
    });
    key('⌫', () => backspace(), {
        utility: true,
        id: 'back',
        aria: 'Delete last digit',
    });
    // Selecting a length preserves session totals and each challenge's
    // progress. Selecting the current length leaves a paused retry intact.
    function chooseDigits(value) {
        const digits = clampDigitCount(value);
        if (digits === digitCount) return;
        prepareLength(digits);
        showChallengeLesson();
        announce(
            `Number of digits: ${digits} digits. A new example is ready. Your scores and achievements are kept.`
        );
    }

    function advance() {
        if (phase === 'finished') {
            openSessionSummary();
            return;
        }
        if (phase === 'ready' || phase === 'lesson') {
            start();
            recall();
        } else if (phase === 'study') recall();
        else start();
    }
    getElement('action').addEventListener('click', advance);
    arena.addEventListener('click', (e) => {
        if (
            e.target.closest('button,a,input,select,textarea,label,.coach,.trainingCard') ||
            window.getSelection()?.toString()
        )
            return;
        if (canStartRound()) advance();
    });
    getElement('skip').addEventListener('click', peekAgain);
    getElement('checkAnswer').addEventListener('click', finishRound);
    getElement('autoSubmit').addEventListener('click', () => {
        prefs.autoSubmit = !prefs.autoSubmit;
        savePreferences();
        updateToggles();
        getElement('settingsStatus').textContent =
            'Auto-submit ' + (prefs.autoSubmit ? 'on' : 'off') + ' for the next number.';
    });
    getElement('restart').addEventListener('click', () => {
        if (getElement('gameSettings').open) getElement('gameSettings').close();
        if (getElement('digitPicker').open) getElement('digitPicker').close();
        reset();
    });
    getElement('color').addEventListener('click', () => {
        if (phase === 'study' || phase === 'recall') return;
        prefs.color = !prefs.color;
        loadChallengeProgress();
        savePreferences();
        getElement('analysisMode').value = mode();
        getElement('coach').hidden = true;
        if (getElement('analysis').open) renderAnalysis();
        if (phase === 'ready' || phase === 'lesson') drawDigits(lessonSequence);
        else if (phase === 'feedback') {
            drawDigits(sequence);
            if (!getElement('review').hidden) renderAnswerReview();
        }
        refreshStats();
        if (phase === 'feedback') renderCoaching(answer === sequence);
    });
    getElement('sound').addEventListener('click', () => {
        prefs.sound = !prefs.sound;
        savePreferences();
        updateToggles();
        if (prefs.sound) {
            chime();
        } else {
            stopChime();
            if (master) master.gain.value = 0;
        }
        getElement('soundStatus').hidden = true;
    });
    getElement('testSound').addEventListener('click', () => {
        const status = getElement('soundStatus');
        status.hidden = false;
        status.textContent = 'Playing a test sound…';
        interruptAudio();
        const generation = chimeGeneration + 1;
        const pending = chime(3, false, 8);
        const timer = setTimeout(() => {
            if (generation === chimeGeneration)
                status.textContent =
                    'No sound yet. Tap Test sound again. Check your volume, silent mode and headphones.';
        }, 1200);
        pending.then((ok) => {
            clearTimeout(timer);
            if (generation === chimeGeneration)
                status.textContent = ok
                    ? 'Test sound started. If you can’t hear it, check your volume, silent mode and headphones.'
                    : 'Sound could not start. Tap Test sound again.';
        });
    });
    document.addEventListener('keydown', (e) => {
        if (
            getElement('gameSettings').open ||
            getElement('digitPicker').open ||
            getElement('sessionSummary').open ||
            phase === 'finished' ||
            !prefs.shortcuts
        )
            return;
        if (
            e.ctrlKey ||
            e.altKey ||
            e.metaKey ||
            e.repeat ||
            ['SELECT', 'INPUT', 'TEXTAREA'].includes(e.target.tagName) ||
            e.target.isContentEditable
        )
            return;
        if (/^\d$/.test(e.key)) {
            e.preventDefault();
            if (['feedback', 'paused'].includes(phase)) {
                start();
                return;
            }
            if (['ready', 'lesson'].includes(phase)) advance();
            if (phase === 'study') recall();
            if (phase === 'recall') inputDigit(e.key);
        } else if (phase === 'recall' && (e.key === 'Backspace' || e.key === 'Delete')) {
            e.preventDefault();
            backspace(e.key === 'Delete');
        } else if (e.key === 'Enter' && !['BUTTON', 'SUMMARY', 'A'].includes(e.target.tagName)) {
            e.preventDefault();
            if (phase === 'recall') finishRound();
            else getElement('action').click();
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) return;
        // Audio may need to be rebuilt after any interruption, even when the
        // game is waiting for input and there is no timer to pause.
        interruptAudio();
        pauseStudy({ leavingPage: true });
    });
    getElement('untimed').addEventListener('click', () => {
        if (phase === 'study' || phase === 'recall') return;
        prefs.untimed = !prefs.untimed;
        speedStep = 0;
        loadChallengeProgress();
        savePreferences();
        refreshStats();
        announce('Timer ' + (prefs.untimed ? 'off' : 'on'));
        if (phase === 'feedback') renderCoaching(answer === sequence);
    });
    getElement('shortcuts').addEventListener('click', () => {
        prefs.shortcuts = !prefs.shortcuts;
        savePreferences();
        updateToggles();
        announce('Keyboard shortcuts ' + (prefs.shortcuts ? 'on' : 'off'));
    });
    getElement('tips').addEventListener('click', () => {
        prefs.tips = !prefs.tips;
        savePreferences();
        updateToggles();
        getElement('settingsStatus').textContent = 'Memory tips ' + (prefs.tips ? 'on' : 'off');
    });
    getElement('insights').addEventListener('click', () => {
        prefs.insights = !prefs.insights;
        savePreferences();
        updateToggles();
        if (!prefs.insights) getElement('coach').hidden = true;
    });
    getElement('patterns').addEventListener('click', () => {
        if (['study', 'recall'].includes(phase)) return;
        changeChallenge(() => (training.patterns = !training.patterns));
        const label = getElement('patterns').textContent.trim();
        if (['ready', 'lesson'].includes(phase)) {
            showLesson(digitCount);
        } else if (phase === 'paused' && lessonExamplePending) {
            showChallengeLesson();
        } else if (phase === 'feedback') {
            if (!retryRound) {
                getElement('detail').textContent = `${label} for the next round.`;
                getElement('action').textContent = 'Next round';
            }
            renderCoaching(answer === sequence);
        }
        getElement('settingsStatus').textContent =
            label +
            '. ' +
            (retryPending
                ? 'Starts after you finish practicing this number.'
                : 'Starts with your next new number.');
    });
    getElement('celebrations').addEventListener('click', () => {
        training.celebrations = !training.celebrations;
        if (!training.celebrations) stopFireworks();
        saveTraining();
        updateToggles();
    });
    getElement('trainingProgress').addEventListener('toggle', () => {
        if (getElement('trainingProgress').open) renderProgress();
    });
    for (let length = 1; length <= MAX_DIGITS; length++)
        getElement('hourLength').add(
            new Option(`${length} ${length === 1 ? 'digit' : 'digits'}`, String(length))
        );
    for (let hour = 0; hour < 24; hour++)
        getElement('hourDetailSelect').add(new Option(hourLabel(hour), String(hour)));
    getElement('hourDetailSelect').value = String(new Date().getHours());
    for (const id of ['hourLength', 'hourPractice', 'hourDetailSelect'])
        getElement(id).addEventListener('change', renderHourlyAnalysis);
    getElement('hourlyAnalysis').addEventListener('toggle', renderHourlyAnalysis);
    getElement('exportHistory').addEventListener('click', exportHistory);
    getElement('importHistory').addEventListener('click', () => getElement('historyFile').click());
    getElement('historyFile').addEventListener('change', async (event) => {
        const file = event.target.files[0];
        event.target.value = '';
        await importHistory(file);
    });
    window.addEventListener('storage', (event) => {
        if (event.key !== HISTORY_STORAGE_KEY && event.key !== null) return;
        refreshStoredHistory();
        if (getElement('analysis').open) renderAnalysis();
        else updateHistoryStorageStatus();
    });
    getElement('analysisTiming').addEventListener('change', renderAnalysis);
    getElement('analysisMode').value = mode();
    getElement('analysisMode').addEventListener('change', renderAnalysis);
    getElement('analysis').addEventListener('toggle', () => {
        if (getElement('analysis').open) renderAnalysis();
    });
    getElement('clearAnalysis').addEventListener('click', () => {
        if (
            !confirm(
                'Clear your saved memory history? Your game, scores and achievements will be kept.'
            )
        )
            return;
        const previousLog = log;
        const previousBlocked = historyReadBlocked;
        const previousUnsaved = historyUnsaved;
        log = { rounds: [], total: 0, lastInsight: -5 };
        historyReadBlocked = false; // Explicitly confirmed clear also permits replacing unreadable history.
        if (!saveLog()) {
            log = previousLog;
            historyReadBlocked = previousBlocked;
            historyUnsaved = previousUnsaved;
            updateHistoryStorageStatus();
            transferMessage('Could not clear saved history.', true);
            return;
        }
        priorCompleted = '';
        transferMessage('Memory history cleared.');
        getElement('coach').hidden = true;
        renderAnalysis();
    });

    // ========================================================================
    // 17 / Settings and digit-picker dialogs
    // Pause study when opening a dialog and restore focus when closing it.
    // ========================================================================
    const settingsDialog = getElement('gameSettings'),
        digitPicker = getElement('digitPicker');
    function syncDigitPicker(n) {
        for (const button of getElement('digitChoices').querySelectorAll('button'))
            button.setAttribute('aria-pressed', String(Number(button.dataset.length) === n));
    }

    function openSettings() {
        if (settingsDialog.open || digitPicker.open) return;
        pauseStudy();
        settingsDialog.showModal();
        document.body.classList.add('settings-open');
        getElement('openSettings').setAttribute('aria-expanded', 'true');
        getElement('closeSettings').focus();
    }

    function openDigits() {
        if (phase === 'finished') return;
        if (settingsDialog.open || digitPicker.open) return;
        pauseStudy();
        syncDigitPicker(digitCount);
        digitPicker.showModal();
        document.body.classList.add('settings-open');
        getElement('openDigits').setAttribute('aria-expanded', 'true');
        getElement('digitChoices').querySelector('[aria-pressed="true"]').focus();
    }
    getElement('openSettings').addEventListener('click', openSettings);
    getElement('openDigits').addEventListener('click', openDigits);
    getElement('closeSettings').addEventListener('click', () => settingsDialog.close());
    getElement('closeDigits').addEventListener('click', () => digitPicker.close());
    getElement('digitChoices').addEventListener('click', (e) => {
        const button = e.target.closest('button[data-length]');
        if (!button) return;
        digitPicker.close();
        chooseDigits(button.dataset.length);
    });
    for (const [dialog, opener] of [
        [settingsDialog, getElement('openSettings')],
        [digitPicker, getElement('openDigits')],
    ]) {
        dialog.addEventListener('click', (e) => {
            if (e.target === dialog) {
                const r = dialog.getBoundingClientRect();
                if (
                    e.clientX < r.left ||
                    e.clientX > r.right ||
                    e.clientY < r.top ||
                    e.clientY > r.bottom
                )
                    dialog.close();
            }
        });
        dialog.addEventListener('close', () => {
            opener.setAttribute('aria-expanded', 'false');
            if (!settingsDialog.open && !digitPicker.open) {
                document.body.classList.remove('settings-open');
                // The close event may arrive after the last digit has already
                // focused Check answer. Keep Enter on the new review action.
                if (document.activeElement !== getElement('checkAnswer')) {
                    opener.focus({ preventScroll: true });
                }
            }
        });
    }

    // Session statistics are independent of lifetime records and analysis exclusions.

    // ========================================================================
    // 18 / Session summary and local Hall of Fame
    // Store separate score categories for timer, color and sequence type. Retain the legacy storage key.
    // ========================================================================
    const SCORES_STORAGE_KEY = 'dibeneditto.numerathon.scores.v1';
    const categoryKeys = [];
    for (const timing of ['untimed', 'timed'])
        for (const color of ['color', 'plain'])
            for (const pattern of ['standard', 'patterns'])
                categoryKeys.push([timing, color, pattern].join(':'));
    const categoryLabel = (k) => {
        const [t, c, p] = k.split(':');
        return `${t === 'timed' ? 'With timer' : 'No timer'} · ${c === 'color' ? 'Color' : 'No color'} · ${p === 'patterns' ? 'Easy patterns' : 'Standard'}`;
    };
    const blankScore = () => ({
        rounds: 0,
        correct: 0,
        digits: 0,
        matched: 0,
        best: 0,
        mastered: 0,
    });
    let sessionScore,
        scoreSaved = false,
        finishedSnapshot = null;
    function resetSessionScore() {
        sessionScore = {
            ...blankScore(),
            started: Date.now(),
            categories: {},
        };
        scoreSaved = false;
        finishedSnapshot = null;
    }

    // Session totals feed both the live statistics and the Finish dialog.
    // Track each score category separately for the local Hall of Fame.
    function trackSessionRound({ record, digits, matched, correct }, completed) {
        const category = [
            record.untimed ? 'untimed' : 'timed',
            record.mode,
            record.patterns ? 'patterns' : 'standard',
        ].join(':');
        sessionScore.categories[category] ??= blankScore();
        const score = sessionScore.categories[category];

        for (const totals of [sessionScore, score]) {
            totals.rounds++;
            totals.digits += digits;
            totals.matched += matched;
            if (correct) {
                totals.correct++;
                totals.best = Math.max(totals.best, digits);
            }
        }
        // Retain the legacy score field for existing Hall of Fame entries.
        // It records a completed level, never a lifetime mastery day.
        if (completed) {
            score.mastered = Math.max(score.mastered, digits);
            sessionScore.mastered = Math.max(sessionScore.mastered, digits);
        }
    }

    const summaryDialog = getElement('sessionSummary');
    function readScores() {
        try {
            const data = JSON.parse(localStorage.getItem(SCORES_STORAGE_KEY) || '{}');
            return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
        } catch {
            return {};
        }
    }

    // Compare completed levels first, then longest correct answer and accuracy. Keep each
    // challenge category on its own leaderboard.
    function rankScores(a, b) {
        return (
            b.mastered - a.mastered ||
            b.best - a.best ||
            b.correct / b.rounds - a.correct / a.rounds ||
            a.date - b.date
        );
    }

    function renderScores() {
        const k = getElement('scoreCategory').value,
            all = readScores();
        const rows = (Array.isArray(all[k]) ? all[k] : [])
            .filter(
                (r) =>
                    r &&
                    Number.isFinite(r.mastered) &&
                    Number.isFinite(r.best) &&
                    r.rounds > 0 &&
                    Number.isFinite(r.correct) &&
                    typeof r.initials === 'string'
            )
            .sort(rankScores)
            .slice(0, 10);
        const out = getElement('scoreRows');
        out.replaceChildren();
        if (!rows.length) {
            out.append(element('p', 'No saved scores for this challenge yet.', 'note'));
            return;
        }
        const table = document.createElement('table'),
            head = document.createElement('thead'),
            hr = document.createElement('tr');
        table.setAttribute('aria-label', categoryLabel(k) + ' leaderboard');
        for (const h of ['Rank', 'Initials', 'Completed', 'Longest number', 'Accuracy']) {
            const th = element('th', h);
            th.scope = 'col';
            hr.append(th);
        }
        head.append(hr);
        table.append(head);
        const body = document.createElement('tbody');
        rows.forEach((r, i) => {
            const tr = document.createElement('tr');
            for (const v of [
                i + 1,
                r.initials || '—',
                r.mastered || '—',
                r.best || '—',
                pct(r.correct, r.rounds),
            ])
                tr.append(element('td', String(v)));
            body.append(tr);
        });
        table.append(body);
        out.append(table);
    }

    function renderSummary() {
        const r = finishedSnapshot;
        getElement('finishBest').textContent = r.best
            ? `${r.best} ${r.best === 1 ? 'digit' : 'digits'}`
            : '—';
        getElement('finishGreeting').textContent =
            r.mastered === MAX_DIGITS
                ? 'Mind Your Digits Champion!'
                : r.rounds
                  ? 'Well played!'
                  : 'Thanks for stopping by!';
        getElement('finishEncourage').textContent =
            r.mastered === MAX_DIGITS
                ? 'You completed the maximum 18-digit level in this session.'
                : r.rounds
                  ? 'Every completed round was an opportunity to learn.'
                  : 'No completed rounds yet. Come back whenever you’re ready.';
        const metrics = getElement('finishMetrics');
        metrics.replaceChildren();
        for (const [v, label] of [
            [r.mastered || '—', 'Digits completed'],
            [pct(r.matched, r.digits), 'Digit accuracy'],
            [r.bestStreak, 'Best streak'],
            [r.correct, 'Correct answers'],
            [r.rounds, 'Rounds completed'],
            [
                r.elapsed < 60 ? `${r.elapsed} sec` : `${Math.floor(r.elapsed / 60)} min`,
                'Time played',
            ],
        ]) {
            const card = element('div', '', 'stat');
            card.append(element('strong', String(v)), element('span', label));
            metrics.append(card);
        }
        getElement('scoreInitials').disabled = scoreSaved || !r.rounds;
        getElement('saveScore').disabled = scoreSaved || !r.rounds;
        getElement('scoreForm').hidden = !r.rounds;
        renderScores();
    }

    function openSessionSummary() {
        if (summaryDialog.open) return;
        if (phase !== 'finished') {
            stopRoundEffects();
            finishedSnapshot = {
                ...sessionScore,
                bestStreak,
                elapsed: Math.max(0, Math.floor((Date.now() - sessionScore.started) / 1000)),
            };
            clearSessionProgress();
            loadChallengeProgress();
            retryRound = guidedRound = lessonExamplePending = false;
            phase = 'finished';
            getElement('openDigits').disabled = true;
            getElement('phase').style.color = '';
            drawDigits('—', true);
            show({
                tag: 'Session complete',
                title: 'Well played!',
                detail: 'View your score or play again.',
                button: 'View results',
            });
            getElement('scoreInitials').value = '';
            getElement('scoreMessage').textContent = '';
            const played = Object.keys(sessionScore.categories).sort((a, b) =>
                rankScores(
                    {
                        ...sessionScore.categories[a],
                        date: 0,
                    },
                    {
                        ...sessionScore.categories[b],
                        date: 0,
                    }
                )
            );
            getElement('scoreCategory').value = played[0] || 'untimed:color:standard';
            chime(1, false, 3, false, false, farewellPlan(finishedSnapshot));
        }
        renderSummary();
        summaryDialog.showModal();
        document.body.classList.add('settings-open');
        getElement('closeSummary').focus({
            preventScroll: true,
        });
    }
    for (const k of categoryKeys) {
        const opt = element('option', categoryLabel(k));
        opt.value = k;
        getElement('scoreCategory').append(opt);
    }
    getElement('scoreCategory').addEventListener('change', renderScores);
    // Apply the same rule while editing and again when submitting, including
    // when the browser supplies the value without firing an input event.
    function normalizeInitials(value) {
        return value
            .toUpperCase()
            .replace(/[^A-Z]/g, '')
            .slice(0, 3);
    }

    getElement('scoreInitials').addEventListener('input', (event) => {
        event.target.value = normalizeInitials(event.target.value);
    });
    getElement('scoreForm').addEventListener('submit', (event) => {
        event.preventDefault();
        if (scoreSaved || !finishedSnapshot?.rounds) return;
        const initials = normalizeInitials(getElement('scoreInitials').value);
        const all = readScores();
        for (const [k, b] of Object.entries(finishedSnapshot.categories)) {
            const rows = Array.isArray(all[k]) ? all[k] : [];
            rows.push({
                initials,
                mastered: b.mastered,
                best: b.best,
                rounds: b.rounds,
                correct: b.correct,
                date: Date.now(),
            });
            all[k] = rows
                .filter((r) => r && r.rounds > 0)
                .sort(rankScores)
                .slice(0, 10);
        }
        try {
            localStorage.setItem(SCORES_STORAGE_KEY, JSON.stringify(all));
            scoreSaved = true;
            getElement('scoreMessage').textContent =
                'Score saved on this device. The top 10 scores are kept.';
            renderSummary();
        } catch {
            getElement('scoreMessage').textContent =
                'We couldn’t save your score on this device. You can still view your results.';
        }
    });
    getElement('endSession').addEventListener('click', openSessionSummary);
    getElement('closeSummary').addEventListener('click', () => summaryDialog.close());
    getElement('doneSummary').addEventListener('click', () => summaryDialog.close());
    getElement('playAgain').addEventListener('click', () => {
        summaryDialog.close();
        reset();
        getElement('action').focus({
            preventScroll: true,
        });
    });
    summaryDialog.addEventListener('close', () => {
        document.body.classList.remove('settings-open');
        if (phase === 'finished')
            getElement('endSession').focus({
                preventScroll: true,
            });
    });

    // ========================================================================
    // 19 / Startup
    // Initialize the game only after state and event handlers are ready.
    // ========================================================================
    buildWordmarks();
    reset();
    updateHistoryStorageStatus();
})();
