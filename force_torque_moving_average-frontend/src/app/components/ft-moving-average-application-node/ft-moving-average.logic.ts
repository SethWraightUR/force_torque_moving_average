import {
    ApplicationVariable,
    isVariableDeclaration,
    isVariableReference,
    ScriptBuilder,
    VariableDeclaration,
    VariableReference,
} from '@universal-robots/contribution-api';
import { SelectedInput } from '@universal-robots/ui-models';
import {
    AXIS_MEANINGS,
    clampVariable,
    declareLocal,
    DEFAULT_DURATION_SECONDS,
    DEFAULT_FREQUENCY_HZ,
    DEFAULT_MODE,
    describeNumberInput,
    explain,
    generateFtAverageFunctions,
    isMode,
    isNumberInput,
    MAX_DURATION_SECONDS,
    MAX_FREQUENCY_HZ,
    MIN_FREQUENCY_HZ,
    normalizeNumberInput,
    numberExpression,
    numberInputProblem,
    parseNumber,
    POSE_AXIS_COUNT,
    ResolvedVariable,
    resultVariableName,
    valueInput,
    variableProblem,
} from '../ft-average-program-node/ft-average-program-node.logic';
import { FtAverageMode, FtNumberInput } from '../ft-average-program-node/ft-average-program-node.node';
import {
    FT_MOVING_AVERAGE_APPLICATION_NODE_TYPE,
    FT_MOVING_AVERAGE_APPLICATION_NODE_VERSION,
    FtMovingAverageApplicationNodeNode,
    FtMovingAverageEntry,
} from './ft-moving-average-application-node.node';

/*
 * Pure logic of the F/T Moving Average application node: defaults, validation, node edits and URScript
 * generation. It has no dependency on the PolyScope X services, so it can be unit tested in isolation.
 * The limits and the parsing of numbers are shared with the "Force/Torque Average" program node.
 */

/**
 * Most blocks the window of one moving average is divided into.
 *
 * The window is not kept as a list of every sample, which would not fit in the memory the controller gives
 * a script thread ("The stack or heap overflowed"). The samples are added up in blocks, and only the sum of
 * each block is kept. A window of up to this many samples has blocks of one sample, so it is exact. A longer
 * window has blocks of `ceil(samples / MOVING_AVERAGE_BLOCKS)` samples, and the oldest samples leave the
 * window one block at a time. The window then holds the requested number of samples, plus up to one block
 * less one sample, so it is at most about 1 % longer than requested.
 */
export const MOVING_AVERAGE_BLOCKS = 100;

/**
 * Most list elements all moving averages together can hold. The scalar force needs one list per average and
 * the pose needs six, one for each axis, and every list has `MOVING_AVERAGE_BLOCKS + 1` elements at most. A
 * URScript number takes about 10 bytes in a list. 12000 elements are about 120 KB, which leaves room for the
 * rest of the program, and is enough for 19 pose averages or 118 scalar ones.
 */
export const MAX_TOTAL_LIST_ELEMENTS = 12000;

/** Name of the thread that updates every moving average, and of the variable that holds its handle. */
export const MOVING_AVERAGE_THREAD_NAME = 'ft_moving_average_thread';
export const MOVING_AVERAGE_THREAD_HANDLE = 'ft_moving_average_thread_handle';

/** Prefix of every helper variable written to the generated script, to avoid clashes with program variables. */
const HELPER_PREFIX = 'ftma_';

/** Default variable names suggested for each mode. */
export const DEFAULT_MOVING_AVERAGE_VARIABLE_NAMES: Record<FtAverageMode, string> = {
    scalar: 'force_moving_avg',
    pose: 'force_torque_moving_avg',
};

/** PolyScope X only accepts variable names that start with a letter and contain letters, digits and underscores. */
const POLYSCOPE_VARIABLE_NAME = /^[A-Za-z]\w*$/;

/** Reasons a variable name typed by the user is rejected. */
export type VariableNameError = 'empty' | 'invalid' | 'in-use';

/**
 * A variable looked up when the node is checked or generated. `declaredByProgramNode` is set for a variable
 * that belongs to a program node. Those are not available when the preamble runs, so they are not accepted.
 */
export interface ResolvedMovingAverageVariable extends ResolvedVariable {
    declaredByProgramNode?: boolean;
}

/** The variables an entry refers to. A typed number, an expression or an own variable has none. */
export interface ResolvedEntry {
    variable?: ResolvedMovingAverageVariable;
    duration?: ResolvedMovingAverageVariable;
    frequency?: ResolvedMovingAverageVariable;
}

/** The resolved variables of every entry, by entry id. */
export type ResolvedEntries = Record<string, ResolvedEntry>;

/** Whether a variable is an application variable, which is one that no program node declares. */
export function isApplicationVariable(variable: { programNodeMetadata?: unknown }): boolean {
    return !variable.programNodeMetadata;
}

/** A variable that can be offered to the user: its name and value type. */
export interface NamedVariable {
    name: string;
    valueType: string;
}

/** Whether a value type is a number, which is what a duration or frequency can be taken from. */
export function isNumericType(valueType: unknown): boolean {
    return valueType === 'float' || valueType === 'integer';
}

/**
 * The variables made in PolyScope X as application variables, from what the application variables service
 * reports. Those variables have no reference, so they are known by their names only.
 */
export function namedApplicationVariables(variables: Record<string, ApplicationVariable> | null | undefined): NamedVariable[] {
    if (!variables || typeof variables !== 'object') {
        return [];
    }
    return Object.values(variables)
        .filter((entry) => !!entry?.variable?.name)
        .map((entry) => ({ name: entry.variable.name, valueType: String(entry.variable.valueType ?? '') }));
}

/**
 * Looks up a variable made in PolyScope X as an application variable by its name. It is described the way
 * a variable found by reference is, with `byName` set because it has no reference.
 */
export function resolveApplicationVariableByName(
    name: unknown,
    variables: Record<string, ApplicationVariable> | null | undefined,
): ResolvedMovingAverageVariable | undefined {
    const found = typeof name === 'string' ? namedApplicationVariables(variables).find((variable) => variable.name === name) : undefined;
    return found
        ? {
              name: found.name,
              valueType: found.valueType as ResolvedMovingAverageVariable['valueType'],
              isDeleted: false,
              isSuppressed: false,
              declaredByProgramNode: false,
              byName: true,
          }
        : undefined;
}

/** A new, practically unique id for an entry. */
export function newEntryId(): string {
    return `ftma-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Whether the text is usable as the name of a variable in PolyScope X. */
export function isPolyscopeVariableName(name: string): boolean {
    return POLYSCOPE_VARIABLE_NAME.test(name);
}

/**
 * Checks a variable name typed by the user.
 * @param takenNames names of all variables that exist
 * @param ownName the name this entry's variable has now, which it may keep
 */
export function validateVariableName(name: string, takenNames: Iterable<string>, ownName?: string): VariableNameError | null {
    const text = name.trim();
    if (!text) {
        return 'empty';
    }
    if (!isPolyscopeVariableName(text)) {
        return 'invalid';
    }
    return text !== ownName && [...takenNames].includes(text) ? 'in-use' : null;
}

/** A variable name that none of `takenNames` uses: `base`, then `base_2`, `base_3` and so on. */
export function uniqueVariableName(base: string, takenNames: Iterable<string>): string {
    const taken = new Set(takenNames);
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) {
        name = `${base}_${suffix}`;
    }
    return name;
}

/** Matches the names {@link DEFAULT_MOVING_AVERAGE_VARIABLE_NAMES} suggests, with or without a number to make them unique. */
const SUGGESTED_NAME = /^(force|force_torque)_moving_avg(_\d+)?$/;

/**
 * The name a variable gets when the mode changes. A name the user chose is kept. A suggested name
 * follows the mode.
 */
export function variableNameForMode(currentName: string, next: FtAverageMode, takenNames: Iterable<string>): string {
    if (currentName.trim() !== '' && !SUGGESTED_NAME.test(currentName)) {
        return currentName;
    }
    const others = [...takenNames].filter((name) => name !== currentName);
    return uniqueVariableName(DEFAULT_MOVING_AVERAGE_VARIABLE_NAMES[next], others);
}

/** Initial value of the result variable for a mode. */
function initialValue(mode: FtAverageMode): string {
    return mode === 'pose' ? 'p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]' : '0.0';
}

/** The number of samples in the window for a duration and a frequency: at least one. */
export function windowSamples(durationSeconds: number, frequencyHz: number): number {
    return Math.max(1, Math.round(durationSeconds * frequencyHz));
}

/** The number a field holds when it was typed, or `undefined` for a variable, an expression or a bad number. */
function typedNumber(input: FtNumberInput): number | undefined {
    return isNumberInput(input) && input.selectedType === SelectedInput.VALUE ? parseNumber(input.value) : undefined;
}

/** Describes what is wrong with a duration or frequency, or returns `undefined` when it is usable. */
export function numberProblem(input: unknown, field: 'duration' | 'frequency', resolved?: ResolvedMovingAverageVariable): string | undefined {
    const problem = numberInputProblem(input, field, resolved);
    if (problem) {
        return problem;
    }
    const usesVariable = isNumberInput(input) && input.selectedType === SelectedInput.VARIABLE;
    if (usesVariable && resolved?.declaredByProgramNode) {
        return `${field === 'duration' ? 'Averaging time' : 'Frequency'} variable must be an application variable`;
    }
    return undefined;
}

/**
 * Describes what is wrong with one entry, or returns `undefined` when it is usable. Whether its variable
 * is shared with another entry is not checked here. See {@link movingAverageProblems}.
 */
export function entryProblem(entry: FtMovingAverageEntry, resolved: ResolvedEntry = {}): string | undefined {
    if (!entry || !isMode(entry.mode)) {
        return 'Select what to measure';
    }
    const problem =
        numberProblem(entry.duration, 'duration', resolved.duration) ??
        numberProblem(entry.frequency, 'frequency', resolved.frequency) ??
        variableProblem(entry.variable, entry.mode, resolved.variable);
    if (problem) {
        return problem;
    }
    return isVariableReference(entry.variable) && resolved.variable?.declaredByProgramNode
        ? 'Variable must be an application variable'
        : undefined;
}

/**
 * Checks every entry. The result holds a message for each entry that cannot run, by entry id.
 * An entry that writes to a variable an earlier entry already writes to is reported too.
 */
export function movingAverageProblems(node: FtMovingAverageApplicationNodeNode, resolved: ResolvedEntries = {}): Record<string, string> {
    const problems: Record<string, string> = {};
    const usedNames = new Set<string>();
    // List elements taken by the entries that can run so far. See MAX_TOTAL_LIST_ELEMENTS.
    let usedElements = 0;
    for (const entry of node?.averages ?? []) {
        const problem = entryProblem(entry, resolved[entry.id]);
        const name = resultVariableName(entry.variable, resolved[entry.id]?.variable);
        if (problem) {
            problems[entry.id] = problem;
        } else if (usedNames.has(name)) {
            problems[entry.id] = 'Variable is already used by another average';
        } else {
            const elements = listElements(entry);
            if (usedElements + elements > MAX_TOTAL_LIST_ELEMENTS) {
                problems[entry.id] =
                    `Not enough controller memory for this window (${elements} list elements, ${MAX_TOTAL_LIST_ELEMENTS - usedElements} left). ` +
                    'Shorten the averaging time or lower the sample rate, or remove another average';
            } else {
                usedElements += elements;
            }
        }
        if (name) {
            usedNames.add(name);
        }
    }
    return problems;
}

/** Makes an entry from a variable. Everything else is the default of a new "Force/Torque Average" node. */
export function createEntry(variable: VariableDeclaration | VariableReference, mode: FtAverageMode = DEFAULT_MODE): FtMovingAverageEntry {
    return {
        id: newEntryId(),
        mode,
        duration: valueInput(DEFAULT_DURATION_SECONDS),
        frequency: valueInput(DEFAULT_FREQUENCY_HZ),
        variable,
    };
}

/** A node with no moving averages, and with verbose mode off. */
export function emptyNode(): FtMovingAverageApplicationNodeNode {
    return { type: FT_MOVING_AVERAGE_APPLICATION_NODE_TYPE, version: FT_MOVING_AVERAGE_APPLICATION_NODE_VERSION, averages: [], verbose: false };
}

/** Returns a copy of the node with verbose mode switched on or off. */
export function withVerbose(node: FtMovingAverageApplicationNodeNode, verbose: boolean): FtMovingAverageApplicationNodeNode {
    return { ...node, verbose };
}

/** Returns a copy of the node with the entry added at the end. */
export function addEntry(node: FtMovingAverageApplicationNodeNode, entry: FtMovingAverageEntry): FtMovingAverageApplicationNodeNode {
    return { ...node, averages: [...(node.averages ?? []), entry] };
}

/** Returns a copy of the node without the entry. Its variable goes with it when the node declared it. */
export function removeEntry(node: FtMovingAverageApplicationNodeNode, id: string): FtMovingAverageApplicationNodeNode {
    return { ...node, averages: (node.averages ?? []).filter((entry) => entry.id !== id) };
}

/** Returns a copy of the node where the entry has the changes. The node is returned as it is when the entry does not exist. */
export function updateEntry(
    node: FtMovingAverageApplicationNodeNode,
    id: string,
    changes: Partial<Omit<FtMovingAverageEntry, 'id'>>,
): FtMovingAverageApplicationNodeNode {
    const averages = node.averages ?? [];
    if (!averages.some((entry) => entry.id === id)) {
        return node;
    }
    return { ...node, averages: averages.map((entry) => (entry.id === id ? { ...entry, ...changes } : entry)) };
}

/**
 * Builds a complete entry from a loaded one. Missing or invalid parameters get their defaults.
 * An entry without a variable cannot be repaired here, so `undefined` is returned for it.
 */
export function normalizeEntry(loaded: Partial<FtMovingAverageEntry> | undefined): FtMovingAverageEntry | undefined {
    const variable = loaded?.variable;
    if (!loaded || (!isVariableDeclaration(variable) && !isVariableReference(variable))) {
        return undefined;
    }
    return {
        id: typeof loaded.id === 'string' && loaded.id ? loaded.id : newEntryId(),
        mode: isMode(loaded.mode) ? loaded.mode : DEFAULT_MODE,
        duration: normalizeNumberInput(loaded.duration, 'duration', DEFAULT_DURATION_SECONDS),
        frequency: normalizeNumberInput(loaded.frequency, 'frequency', DEFAULT_FREQUENCY_HZ),
        variable,
    };
}

/** Builds a complete node from a loaded one, which may be incomplete. Entries that cannot be used are dropped. */
export function normalizeNode(loaded: Partial<FtMovingAverageApplicationNodeNode> | undefined): FtMovingAverageApplicationNodeNode {
    const averages = Array.isArray(loaded?.averages) ? loaded.averages : [];
    return {
        ...emptyNode(),
        averages: averages.map((entry) => normalizeEntry(entry)).filter((entry): entry is FtMovingAverageEntry => !!entry),
        // A node saved before verbose mode existed has no setting, which means off.
        verbose: loaded?.verbose === true,
    };
}

/** Names of the helper variables of one moving average. They are unique per entry. */
export function helperNames(index: number) {
    const base = `${HELPER_PREFIX}${index}`;
    return {
        left: `${base}_left`,
        /** Samples in the window that was asked for. */
        size: `${base}_size`,
        /** Samples in one block. */
        block: `${base}_block`,
        /** Slots in the ring of blocks: the blocks of the window and the one being filled. */
        ring: `${base}_ring`,
        /** Blocks of the window that are complete. */
        blocks: `${base}_blocks`,
        /** Samples in the block being filled. */
        inblock: `${base}_inblock`,
        next: `${base}_next`,
        /** Samples the window holds now. */
        filled: `${base}_filled`,
        /** Slot of the block being filled. */
        index: `${base}_index`,
        duration: `${base}_duration`,
        frequency: `${base}_frequency`,
        wait: `${base}_wait`,
        sample: `${base}_sample`,
        sum: (axis: number | null) => (axis === null ? `${base}_sum` : `${base}_sum${axis}`),
        buffer: (axis: number | null) => (axis === null ? `${base}_buffer` : `${base}_buffer${axis}`),
    };
}

/** A number as it is written to the script: a literal, a variable name or a parenthesised expression, on one line. */
function scriptNumber(input: FtNumberInput, resolved?: ResolvedMovingAverageVariable): string {
    return numberExpression(input, resolved).replace(/\s+/g, ' ');
}

/**
 * How a window of `samples` samples is divided into blocks: the samples in a block, and the number of blocks.
 * A window of up to {@link MOVING_AVERAGE_BLOCKS} samples has blocks of one sample. The blocks hold at least
 * the samples of the window, and fewer than one block more.
 */
export function blockLayout(samples: number): { blockSize: number; blocks: number } {
    const blockSize = Math.max(1, Math.ceil(samples / MOVING_AVERAGE_BLOCKS));
    return { blockSize, blocks: Math.max(1, Math.ceil(samples / blockSize)) };
}

/**
 * The number of slots in the list that holds the sum of every block: the blocks of the window and the block
 * being filled. A window with typed numbers is only as large as it needs to be.
 */
export function ringSize(entry: FtMovingAverageEntry): number {
    const duration = typedNumber(entry.duration);
    const frequency = typedNumber(entry.frequency);
    if (duration === undefined || frequency === undefined) {
        return MOVING_AVERAGE_BLOCKS + 1;
    }
    return blockLayout(windowSamples(duration, frequency)).blocks + 1;
}

/** The axes an entry measures: none for the scalar force, which has a single value, or each of the six for the pose. */
function axesOf(mode: FtAverageMode): Array<number | null> {
    return mode === 'pose' ? Array.from({ length: POSE_AXIS_COUNT }, (_, axis) => axis) : [null];
}

/** The number of list elements an entry takes on the controller: one list for the scalar force, six for the pose. */
export function listElements(entry: FtMovingAverageEntry): number {
    return ringSize(entry) * axesOf(entry.mode).length;
}

/** Plain-English description of what one axis of an entry is, for the comments of verbose mode. */
function axisMeaning(axis: number | null): string {
    return axis === null ? 'the overall force (in newtons)' : AXIS_MEANINGS[axis];
}

/**
 * Declares the local variables the thread keeps for one moving average.
 * In verbose mode every variable gets a comment that says what it means.
 */
function declareHelpers(builder: ScriptBuilder, entry: FtMovingAverageEntry, index: number, name: string, verbose: boolean): void {
    const helpers = helperNames(index);
    const slots = ringSize(entry);
    explain(
        builder,
        verbose,
        `Working variables of the moving average that fills ${name}. They belong to this thread only, so they cannot clash with the variables of the program.`,
    );
    // Counts and sizes that are computed with floor() are floats from the start, so a variable never changes type.
    declareLocal(
        builder,
        verbose,
        helpers.left,
        '0.0',
        'how many controller cycles are still to pass before the next reading is due. When it falls below 1, a reading is taken. A controller cycle is one tiny fixed time step of the robot controller.',
    );
    declareLocal(
        builder,
        verbose,
        helpers.size,
        '0.0',
        'how many readings the average is meant to cover (averaging time multiplied by sample rate). It is remembered so the script can notice when the settings change.',
    );
    declareLocal(
        builder,
        verbose,
        helpers.block,
        '1.0',
        'how many readings are added together into one block. Short averages use blocks of one reading. Long averages use bigger blocks so that no more than 100 blocks are needed, which keeps the memory use small.',
    );
    declareLocal(
        builder,
        verbose,
        helpers.ring,
        '2.0',
        'how many block slots are in use. It is the number of blocks the average covers plus one extra slot for the block that is being filled. The slots form a ring: after the last slot the first one is used again.',
    );
    declareLocal(builder, verbose, helpers.blocks, '0', 'how many finished blocks the average holds at the moment.');
    declareLocal(builder, verbose, helpers.inblock, '0', 'how many readings have been put into the block that is being filled right now.');
    declareLocal(
        builder,
        verbose,
        helpers.next,
        '1.0',
        'a scratch number: the number of readings the average should cover according to the latest settings. It is compared with the remembered size to see whether the settings changed.',
    );
    declareLocal(
        builder,
        verbose,
        helpers.filled,
        '0.0',
        'how many readings the published average is based on right now. It is smaller than the size while the average is still filling up after the program started.',
    );
    declareLocal(builder, verbose, helpers.index, '0', 'the number of the ring slot that holds the block being filled (0 is the first slot).');
    declareLocal(builder, verbose, helpers.duration, '0.0', 'the averaging time in seconds. It says how far back in time the average looks.');
    declareLocal(builder, verbose, helpers.frequency, '0.0', 'the sample rate in readings per second (Hz). It says how often a reading is taken.');
    declareLocal(
        builder,
        verbose,
        helpers.wait,
        '1.0',
        'how many controller cycles pass between two readings. It is worked out from the sample rate.',
    );
    declareLocal(
        builder,
        verbose,
        helpers.sample,
        entry.mode === 'pose' ? initialValue('pose') : '0.0',
        entry.mode === 'pose'
            ? 'the newest force/torque reading, which holds six numbers. It is replaced every time a reading is taken.'
            : 'the newest force reading in newtons. It is replaced every time a reading is taken.',
    );
    for (const axis of axesOf(entry.mode)) {
        declareLocal(
            builder,
            verbose,
            helpers.sum(axis),
            '0.0',
            `the running total of all readings inside the average, for ${axisMeaning(axis)}. Dividing it by the number of readings gives the average.`,
        );
        declareLocal(
            builder,
            verbose,
            helpers.buffer(axis),
            `make_list(${slots}, 0.0)`,
            `the ring of block totals for ${axisMeaning(axis)}. Each slot holds the total of the readings of one block, so the script never has to remember every single reading. ` +
                `It is created with ${slots} slots that all start at 0.0, which is the most that is ever needed.`,
        );
    }
}

/**
 * Writes the part of the thread loop that keeps one moving average up to date. It runs once per controller
 * cycle and only does work when a sample is due:
 *
 * 1. Read the duration and the frequency, keep them within the limits and work out the window size and how
 *    it is divided into blocks (see {@link MOVING_AVERAGE_BLOCKS}). The window starts again when its size
 *    changes, which can only happen when a number comes from a variable or an expression.
 * 2. Take a sample and add it to the sum of the window and to the sum of the block being filled. When that
 *    block is complete, the next slot of the ring is taken for a new block. Once the window holds all of its
 *    blocks, that slot holds the oldest block, whose sum leaves the sum of the window. Only the sum of every
 *    block is kept, never the samples, and the cost of a sample does not depend on the size of the window.
 * 3. Store the sum divided by the number of samples held. While the window is still filling, that is the
 *    average of the samples so far.
 * 4. Count the controller cycles (`get_steptime()`) until the next sample.
 *
 * In verbose mode every line or group of lines is explained in plain English. The comments change nothing
 * about what the script does.
 */
function appendUpdate(builder: ScriptBuilder, entry: FtMovingAverageEntry, index: number, resolved: ResolvedEntry, verbose: boolean): void {
    const helpers = helperNames(index);
    const name = resultVariableName(entry.variable, resolved.variable);
    const axes = axesOf(entry.mode);
    const pose = entry.mode === 'pose';
    const slots = ringSize(entry);
    const say = (text: string) => explain(builder, verbose, text);

    say(
        `Is a new reading due? ${helpers.left} counts down the controller cycles until the next reading. Everything inside this check only happens when it has run out (it is below 1). ` +
            'In all other cycles the script skips to the countdown at the very end.',
    );
    builder.ifCondition(`${helpers.left} < 1`);

    // 1. Read the numbers now and keep them within the limits of the number fields.
    say(
        'PART 1 - Read the settings again. This is done before every reading, so a change of the averaging time or of the sample rate (for example from a variable) takes effect straight away.',
    );
    say(`${helpers.duration} gets the averaging time in seconds.`);
    builder.assign(helpers.duration, scriptNumber(entry.duration, resolved.duration));
    say(`${helpers.frequency} gets the sample rate in readings per second.`);
    builder.assign(helpers.frequency, scriptNumber(entry.frequency, resolved.frequency));
    say(`Keep the averaging time between 0 and ${MAX_DURATION_SECONDS} seconds. A value outside that range is replaced by the nearest allowed value.`);
    clampVariable(builder, verbose, helpers.duration, 0, MAX_DURATION_SECONDS);
    say(
        `Keep the sample rate between ${MIN_FREQUENCY_HZ} and ${MAX_FREQUENCY_HZ} readings per second. This also makes sure the script can never divide by zero.`,
    );
    clampVariable(builder, verbose, helpers.frequency, MIN_FREQUENCY_HZ, MAX_FREQUENCY_HZ);

    // Number of samples in the window: at least one.
    say(
        'Work out how many readings the average should cover: averaging time multiplied by sample rate, rounded to the nearest whole number. ' +
            'For example 2 seconds at 100 readings per second is 200 readings.',
    );
    builder.assign(helpers.next, `floor(${helpers.duration} * ${helpers.frequency} + 0.5)`);
    say('There must be at least one reading, otherwise there would be nothing to average.');
    clampVariable(builder, verbose, helpers.next, 1);

    // A window of another size starts again, because the blocks it holds no longer fit it.
    say(
        'Has the number of readings changed since last time (this also happens on the very first pass)? If so, the old totals no longer fit, so the average is set up again from scratch.',
    );
    builder.ifCondition(`${helpers.next} != ${helpers.size}`);
    say('Remember the new number of readings.');
    builder.assign(helpers.size, helpers.next);
    // Samples per block: the window size divided by the blocks, rounded up. This is blockLayout() in script form.
    say(
        `Work out how many readings go into one block: the number of readings divided by ${MOVING_AVERAGE_BLOCKS}, rounded up. ` +
            `Averages of up to ${MOVING_AVERAGE_BLOCKS} readings get blocks of exactly one reading.`,
    );
    builder.assign(helpers.block, `floor((${helpers.next} + ${MOVING_AVERAGE_BLOCKS - 1}) / ${MOVING_AVERAGE_BLOCKS})`);
    // Slots in the ring: the blocks of the window, rounded up, and one more for the block being filled.
    say('Work out how many block slots are needed: enough blocks to cover all the readings (rounded up), plus one more slot for the block that is being filled.');
    builder.assign(helpers.ring, `floor((${helpers.next} + ${helpers.block} - 1) / ${helpers.block}) + 1`);
    // The list has room for no more than it was declared with. This only matters if the rounding differs.
    say(`Safety net: never use fewer than 2 slots, and never more slots than the list has room for (${slots}). Normally this changes nothing.`);
    clampVariable(builder, verbose, helpers.ring, 2, slots);
    say('Start counting again: no finished blocks, nothing in the block being filled, no readings held, and the first slot of the ring is the one in use.');
    builder.assign(helpers.blocks, '0');
    builder.assign(helpers.inblock, '0');
    builder.assign(helpers.filled, '0.0');
    builder.assign(helpers.index, '0');
    say(
        pose
            ? 'Clear the running total of each of the six force/torque values, and empty the first slot of each of the six rings.'
            : 'Clear the running total of the force, and empty the first slot of the ring.',
    );
    for (const axis of axes) {
        builder.assign(helpers.sum(axis), '0.0');
        builder.assign(`${helpers.buffer(axis)}[0]`, '0.0');
    }
    say('End of the set-up that is only needed when the number of readings changes.');
    builder.end();

    // 2. Take a sample and add it to the window and to the block being filled.
    say('PART 2 - Take a reading.');
    say(
        pose
            ? `Ask the robot for the force and torque it feels right now on all six axes (get_tcp_force()) and keep them in ${helpers.sample}.`
            : `Ask the robot for the overall force it feels right now (force(), in newtons) and keep it in ${helpers.sample}.`,
    );
    builder.assign(helpers.sample, pose ? 'get_tcp_force()' : 'force()');
    say(
        pose
            ? `Add each of the six new numbers to two places: the running total of the whole average, and the slot of the block being filled (slot number ${helpers.index}). ` +
                  `${helpers.sample}[0] to ${helpers.sample}[5] are force X, force Y, force Z, torque X, torque Y and torque Z.`
            : `Add the new reading to two places: the running total of the whole average, and the slot of the block being filled (slot number ${helpers.index}).`,
    );
    for (const axis of axes) {
        const value = axis === null ? helpers.sample : `${helpers.sample}[${axis}]`;
        const slot = `${helpers.buffer(axis)}[${helpers.index}]`;
        builder.assign(helpers.sum(axis), `${helpers.sum(axis)} + ${value}`);
        builder.assign(slot, `${slot} + ${value}`);
    }
    say('One more reading is now in the block that is being filled, so count it.');
    builder.assign(helpers.inblock, `${helpers.inblock} + 1`);
    // A complete block: move on to the next slot of the ring.
    say('Is the block full? If so, close it and start a new block in the next slot of the ring.');
    builder.ifCondition(`${helpers.inblock} >= ${helpers.block}`);
    say('The new block is still empty.');
    builder.assign(helpers.inblock, '0');
    say('Move on to the next slot of the ring.');
    builder.assign(helpers.index, `${helpers.index} + 1`);
    say('If that was the last slot, go back to the first one. This is why it is called a ring.');
    builder.ifCondition(`${helpers.index} >= ${helpers.ring}`);
    builder.assign(helpers.index, '0');
    builder.end();
    say(`Are there still free slots, so that the average does not yet cover all of its blocks? (${helpers.blocks} counts the finished blocks.)`);
    builder.ifCondition(`${helpers.blocks} < ${helpers.ring} - 1`);
    // The window is still filling, so no block leaves it.
    say('Yes: the average is still filling up, so no old block has to be removed. Just count the new finished block.');
    builder.assign(helpers.blocks, `${helpers.blocks} + 1`);
    builder.endBlock();
    builder.else();
    // The window holds all of its blocks, so the oldest one, which is in the slot now taken, leaves it.
    say(
        'No: the average already covers all of its blocks. The slot that was just taken still holds the oldest block, which is now too old to count. ' +
            'Take the total of that old block out of the running total.',
    );
    for (const axis of axes) {
        builder.assign(helpers.sum(axis), `${helpers.sum(axis)} - ${helpers.buffer(axis)}[${helpers.index}]`);
    }
    builder.end();
    // The slot starts empty, whatever it held before.
    say('Empty the slot of the new block, so it starts from zero whatever it held before.');
    for (const axis of axes) {
        builder.assign(`${helpers.buffer(axis)}[${helpers.index}]`, '0.0');
    }
    say('End of the handling of a full block.');
    builder.end();
    say('Work out how many readings the running total covers now: the finished blocks (blocks multiplied by readings per block) plus the readings in the block being filled.');
    builder.assign(helpers.filled, `${helpers.blocks} * ${helpers.block} + ${helpers.inblock}`);

    // 3. Publish the average of the samples in the window.
    if (pose) {
        say(
            `PART 3 - Publish the result. Divide each running total by the number of readings it covers (${helpers.filled}) and store the six averages in ${name}, ` +
                'in the order force X, force Y, force Z, torque X, torque Y, torque Z. Other parts of the program can read them at any time.',
        );
        const averages = axes.map((axis) => `${helpers.sum(axis)} / ${helpers.filled}`).join(', ');
        builder.assign(name, `p[${averages}]`);
    } else {
        say(
            `PART 3 - Publish the result. Divide the running total by the number of readings it covers (${helpers.filled}) and store the average in ${name}. ` +
                'Other parts of the program can read it at any time.',
        );
        builder.assign(name, `${helpers.sum(null)} / ${helpers.filled}`);
    }

    // 4. Controller cycles until the next sample, at least one.
    say(
        'PART 4 - Work out when the next reading is due. 1 divided by the sample rate is the time between readings in seconds, and get_steptime() is the length of one controller cycle in seconds. ' +
            'Dividing the first by the second gives the number of cycles to wait, rounded to a whole number.',
    );
    builder.assign(helpers.wait, `floor((1.0 / ${helpers.frequency}) / get_steptime() + 0.5)`);
    say('The robot cannot take readings faster than once per cycle, so wait at least one cycle.');
    clampVariable(builder, verbose, helpers.wait, 1);
    say(`Start the countdown: ${helpers.left} is the number of cycles to wait.`);
    builder.assign(helpers.left, helpers.wait);
    say('End of the part that only runs when a reading is due.');
    builder.end();

    say('This cycle is over, so the countdown goes down by one. When it falls below 1 the next reading is taken.');
    builder.assign(helpers.left, `${helpers.left} - 1`);
}

/**
 * Generates the preamble: it declares the result variable of every valid moving average and starts one thread
 * that keeps all of them up to date for as long as the program runs. An entry that cannot run is skipped and
 * only leaves a comment. Nothing is generated when no entry can run.
 *
 * Helper variables are declared `local` in the thread, so they never clash with program variables.
 *
 * When `node.verbose` is on, the script carries plain-English comments that explain every variable where it
 * is declared and what every line or group of lines does. The comments change nothing about what runs.
 */
export function generateMovingAveragePreamble(node: FtMovingAverageApplicationNodeNode, resolved: ResolvedEntries = {}): ScriptBuilder {
    const builder = new ScriptBuilder();
    const verbose = node?.verbose === true;
    const problems = movingAverageProblems(node, resolved);
    const runnable: FtMovingAverageEntry[] = [];
    for (const entry of node?.averages ?? []) {
        const problem = problems[entry.id];
        if (problem) {
            const name = resultVariableName(entry.variable, resolved[entry.id]?.variable);
            builder.comment(`F/T Moving Average: "${name}" is skipped. ${problem}`.replace(/\s+/g, ' '));
        } else {
            runnable.push(entry);
        }
    }
    if (runnable.length === 0) {
        return builder;
    }

    explain(
        builder,
        verbose,
        'F/T Moving Average, how it works: a moving average is the average of the force readings of the last few seconds. ' +
            'It keeps changing as new readings come in and old ones become too old to count. ' +
            'A separate task (a "thread") runs next to the main program and updates the average variables below for as long as the program runs.',
    );
    builder.comment('F/T Moving Average: result variables');
    explain(
        builder,
        verbose,
        'Each result variable is declared as "global", which means the whole program can read it. It starts at zero until the first reading has been taken.',
    );
    for (const entry of runnable) {
        // A variable declared by another application node is already declared. Only a variable of this node is.
        if (isVariableDeclaration(entry.variable)) {
            explain(
                builder,
                verbose,
                entry.mode === 'pose'
                    ? `${entry.variable.name} is a RESULT. It holds six numbers: the moving average of force X, force Y, force Z, torque X, torque Y and torque Z. ` +
                          'A "pose" variable is only used as a convenient box for six numbers, it is not a position.'
                    : `${entry.variable.name} is a RESULT. It holds one number: the moving average of the overall force in newtons.`,
            );
            builder.globalVariable(entry.variable.name, initialValue(entry.mode));
        } else {
            explain(
                builder,
                verbose,
                `${resultVariableName(entry.variable, resolved[entry.id]?.variable)} is a result variable that is declared somewhere else, so it is not declared again here.`,
            );
        }
    }

    builder.comment('F/T Moving Average: a thread keeps every moving average up to date');
    explain(
        builder,
        verbose,
        `This is where the thread called ${MOVING_AVERAGE_THREAD_NAME} is defined. Nothing in it runs yet. It only starts running when the "run" line at the very end of this section is reached.`,
    );
    builder.defineThread(MOVING_AVERAGE_THREAD_NAME);
    runnable.forEach((entry, index) =>
        declareHelpers(builder, entry, index, resultVariableName(entry.variable, resolved[entry.id]?.variable), verbose),
    );
    explain(builder, verbose, 'Repeat everything below for as long as the program runs. One pass of this loop takes exactly one controller cycle.');
    builder.beginWhileTrue();
    runnable.forEach((entry, index) => {
        const name = resultVariableName(entry.variable, resolved[entry.id]?.variable);
        const duration = describeNumberInput(entry.duration, resolved[entry.id]?.duration, DEFAULT_DURATION_SECONDS);
        const frequency = describeNumberInput(entry.frequency, resolved[entry.id]?.frequency, DEFAULT_FREQUENCY_HZ);
        builder.comment(
            `${name} = moving average of ${entry.mode === 'pose' ? 'get_tcp_force()' : 'force()'} over ${duration} s at ${frequency} Hz`.replace(
                /\s+/g,
                ' ',
            ),
        );
        appendUpdate(builder, entry, index, resolved[entry.id] ?? {}, verbose);
    });
    explain(
        builder,
        verbose,
        'sync() pauses the thread until the next controller cycle starts (normally every 2 milliseconds). Without it the loop would run as fast as it can and block the robot controller.',
    );
    builder.sync();
    explain(builder, verbose, 'End of the endless loop. The thread goes back to the start of the loop.');
    builder.end();
    explain(builder, verbose, `End of the definition of ${MOVING_AVERAGE_THREAD_NAME}.`);
    builder.end();
    explain(
        builder,
        verbose,
        `Start the thread now. ${MOVING_AVERAGE_THREAD_HANDLE} remembers the running thread, so the program could stop it later if it needed to.`,
    );
    builder.runThread(MOVING_AVERAGE_THREAD_HANDLE, MOVING_AVERAGE_THREAD_NAME);
    return builder;
}

/**
 * Generates the whole preamble of the application node. It starts with the functions that every
 * "Force/Torque Average" program node calls, because the preamble of this node is generated once and before
 * the preamble of any program node. The moving averages follow. The functions do not depend on the entries, so
 * they are defined even when no moving average can run.
 */
export function generateApplicationPreamble(node: FtMovingAverageApplicationNodeNode, resolved: ResolvedEntries = {}): ScriptBuilder {
    const builder = generateFtAverageFunctions(node?.verbose === true);
    builder.addRaw(generateMovingAveragePreamble(node, resolved).getScript());
    return builder;
}
