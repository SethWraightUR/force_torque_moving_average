import {
    AdvancedTranslatedProgramLabel,
    isVariableDeclaration,
    isVariableReference,
    ScriptBuilder,
    ValidationResponse,
    VariableDeclaration,
    VariableReference,
} from '@universal-robots/contribution-api';
import { SelectedInput } from '@universal-robots/ui-models';
import {
    FT_AVERAGE_PROGRAM_NODE_TYPE,
    FT_AVERAGE_PROGRAM_NODE_VERSION,
    FtAverageMode,
    FtAverageProgramNodeNode,
    FtAverageProgramNodeParameters,
    FtAverageVariableType,
    FtNumberInput,
} from './ft-average-program-node.node';

/*
 * Pure logic of the Force Torque Moving Average program node: limits, parsing, validation, labels and
 * URScript generation. It has no dependency on the PolyScope X services, so it can be unit tested in isolation.
 */

/** Defaults given to a newly inserted node. */
export const DEFAULT_MODE: FtAverageMode = 'scalar';
export const DEFAULT_DURATION_SECONDS = 1;
export const DEFAULT_FREQUENCY_HZ = 100;

/** Longest averaging time accepted, in seconds. */
export const MAX_DURATION_SECONDS = 3600;
/** Sampling frequency limits, in Hz. The robot control loop runs at 500 Hz, so it cannot be sampled faster. */
export const MIN_FREQUENCY_HZ = 0.1;
export const MAX_FREQUENCY_HZ = 500;

/** Default variable names suggested for each mode. */
export const DEFAULT_VARIABLE_NAMES: Record<FtAverageMode, string> = {
    scalar: 'force_avg',
    pose: 'force_torque_avg',
};

/** Number of axes returned by `get_tcp_force()`: Fx, Fy, Fz, TRx, TRy, TRz. */
export const POSE_AXIS_COUNT = 6;

/** Prefix of every helper variable written to the generated script, to avoid clashes with program variables. */
const HELPER_PREFIX = 'ftavg_';

/** Decimals used for number literals. URScript literals must not use exponent notation. */
const LITERAL_DECIMALS = 6;

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Reasons a duration or frequency entered by the user is rejected. */
export type NumberError = 'not-a-number' | 'too-small' | 'too-large';

/** Name and state of a referenced variable, looked up when the node is checked or generated. */
export interface ResolvedVariable {
    name: string;
    valueType: VariableDeclaration['valueType'];
    isDeleted?: boolean;
    isSuppressed?: boolean;
    /**
     * The variable was found by its name, not by a reference. That is how an application variable made in
     * PolyScope X is found, as it has no reference. A name-only number input is accepted for such a variable.
     */
    byName?: boolean;
}

/** The two numbers the user sets. */
export type NumberField = 'duration' | 'frequency';

/** The variables the duration and frequency refer to, when they are taken from a variable. */
export type ResolvedInputs = Partial<Record<NumberField, ResolvedVariable>>;

/** Whether the text is usable as a URScript variable name. */
export function isVariableName(name: string): boolean {
    return VARIABLE_NAME.test(name);
}

/** The variable type that receives the result in the given mode. */
export function variableTypeForMode(mode: FtAverageMode): FtAverageVariableType {
    return mode === 'pose' ? 'pose' : 'float';
}

export function isMode(value: unknown): value is FtAverageMode {
    return value === 'scalar' || value === 'pose';
}

/**
 * Converts text typed by the user to a number. Returns `undefined` when it is not a finite number.
 */
export function parseNumber(value: unknown): number | undefined {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value !== 'string' || value.trim() === '') {
        return undefined;
    }
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
}

function checkRange(value: unknown, min: number, max: number): NumberError | null {
    const parsed = parseNumber(value);
    if (parsed === undefined) {
        return 'not-a-number';
    }
    if (parsed < min) {
        return 'too-small';
    }
    if (parsed > max) {
        return 'too-large';
    }
    return null;
}

/** Checks the averaging time. It must be greater than zero and at most {@link MAX_DURATION_SECONDS}. */
export function checkDuration(value: unknown): NumberError | null {
    // Zero would produce no samples, so the smallest accepted value is the smallest positive number.
    return checkRange(value, Number.MIN_VALUE, MAX_DURATION_SECONDS);
}

/** Checks the sampling frequency. It must be within {@link MIN_FREQUENCY_HZ} to {@link MAX_FREQUENCY_HZ}. */
export function checkFrequency(value: unknown): NumberError | null {
    return checkRange(value, MIN_FREQUENCY_HZ, MAX_FREQUENCY_HZ);
}

/** The check that applies to each number field. */
const NUMBER_CHECKS: Record<NumberField, (value: unknown) => NumberError | null> = {
    duration: checkDuration,
    frequency: checkFrequency,
};

/** Variable types a duration or frequency can be taken from. */
const NUMERIC_VARIABLE_TYPES: ReadonlyArray<VariableDeclaration['valueType']> = ['float', 'integer'];

/** Whether the value has the shape of a {@link FtNumberInput}. */
export function isNumberInput(value: unknown): value is FtNumberInput {
    const input = value as Partial<FtNumberInput> | null | undefined;
    return (
        !!input &&
        typeof input === 'object' &&
        (input.selectedType === SelectedInput.VALUE ||
            input.selectedType === SelectedInput.VARIABLE ||
            input.selectedType === SelectedInput.EXPRESSION) &&
        (typeof input.value === 'string' || typeof input.value === 'number')
    );
}

/** A number the user typed. */
export function valueInput(value: number): FtNumberInput {
    return { selectedType: SelectedInput.VALUE, value };
}

/**
 * Describes what is wrong with a duration or frequency, or returns `undefined` when it is usable.
 * A variable is checked using its resolved description.
 */
export function numberInputProblem(input: unknown, field: NumberField, resolved?: ResolvedVariable): string | undefined {
    const name = field === 'duration' ? 'Averaging time' : 'Frequency';
    if (!isNumberInput(input)) {
        return `${name} is missing`;
    }
    switch (input.selectedType) {
        case SelectedInput.VARIABLE:
            if (!resolved?.name || (!input.reference && !resolved.byName)) {
                return `${name} variable not found`;
            }
            if (resolved.isDeleted) {
                return `${name} variable is deleted`;
            }
            if (resolved.isSuppressed) {
                return `${name} variable is suppressed`;
            }
            return NUMERIC_VARIABLE_TYPES.includes(resolved.valueType) ? undefined : `${name} variable must be a number`;
        case SelectedInput.EXPRESSION:
            return String(input.value).trim() === '' ? `Enter an expression for the ${name.toLowerCase()}` : undefined;
        default:
            if (!NUMBER_CHECKS[field](input.value)) {
                return undefined;
            }
            return field === 'duration'
                ? `Averaging time must be greater than 0 and at most ${MAX_DURATION_SECONDS} s`
                : `Frequency must be between ${MIN_FREQUENCY_HZ} and ${MAX_FREQUENCY_HZ} Hz`;
    }
}

/** Text that shows a duration or frequency to the user: the number, the variable name or the expression. */
export function describeNumberInput(input: unknown, resolved: ResolvedVariable | undefined, fallback: number): string {
    if (!isNumberInput(input)) {
        return String(fallback);
    }
    switch (input.selectedType) {
        case SelectedInput.VARIABLE:
            return resolved?.name ?? String(input.value);
        case SelectedInput.EXPRESSION:
            return String(input.value).trim();
        default:
            return String(parseNumber(input.value) ?? input.value);
    }
}

/**
 * Text for the program tree: a typed number is joined to its unit (`2s`), while the name of a variable or
 * an expression is followed by the unit in parentheses (`my_time (s)`), so the unit is not mistaken for part of the name.
 */
export function labelNumberInput(input: unknown, resolved: ResolvedVariable | undefined, fallback: number, unit: string): string {
    const text = describeNumberInput(input, resolved, fallback);
    const typed = !isNumberInput(input) || input.selectedType === SelectedInput.VALUE;
    return typed ? `${text}${unit}` : `${text} (${unit})`;
}

/** URScript for a valid duration or frequency: a number literal, a variable name or a parenthesised expression. */
export function numberExpression(input: FtNumberInput, resolved?: ResolvedVariable): string {
    switch (input.selectedType) {
        case SelectedInput.VARIABLE:
            return resolved?.name ?? '';
        case SelectedInput.EXPRESSION:
            return `(${String(input.value).trim()})`;
        default:
            return formatNumber(parseNumber(input.value) as number);
    }
}

/**
 * Makes a duration or frequency loaded from a saved node usable.
 * A number saved by version 1.0.0 becomes a typed value. A typed value that is out of range gets the fallback.
 * A variable or an expression is kept as it is. It is reported by {@link numberInputProblem} when it is wrong.
 */
export function normalizeNumberInput(input: unknown, field: NumberField, fallback: number): FtNumberInput {
    const check = NUMBER_CHECKS[field];
    if (isNumberInput(input) && input.selectedType !== SelectedInput.VALUE) {
        return input;
    }
    const value = isNumberInput(input) ? input.value : input;
    return check(value) ? valueInput(fallback) : valueInput(parseNumber(value) as number);
}

/**
 * Formats a number as a plain URScript float literal, e.g. 0.01 -> "0.01", 2 -> "2.0".
 */
export function formatNumber(value: number): string {
    const fixed = value.toFixed(LITERAL_DECIMALS).replace(/0+$/, '');
    return fixed.endsWith('.') ? `${fixed}0` : fixed;
}

/**
 * Describes what is wrong with the variable that receives the result, or returns `undefined` when it is usable.
 * A declaration is checked against the node's mode. A reference is checked using its resolved description.
 */
export function variableProblem(
    variable: VariableDeclaration | VariableReference | undefined,
    mode: FtAverageMode,
    resolved?: ResolvedVariable,
): string | undefined {
    const expectedType = variableTypeForMode(mode);
    if (isVariableDeclaration(variable)) {
        if (!isVariableName(variable.name ?? '')) {
            return 'Enter a valid variable name';
        }
        return variable.valueType === expectedType ? undefined : `Variable must be a ${expectedType} variable`;
    }
    if (isVariableReference(variable)) {
        if (!resolved?.name) {
            return 'Variable not found';
        }
        if (resolved.isDeleted) {
            return 'Variable is deleted';
        }
        if (resolved.isSuppressed) {
            return 'Variable is suppressed';
        }
        if (!isVariableName(resolved.name)) {
            return 'Enter a valid variable name';
        }
        return resolved.valueType === expectedType ? undefined : `Variable must be a ${expectedType} variable`;
    }
    return 'Select a variable';
}

/** Name of the variable that receives the result, or an empty string when it cannot be determined. */
export function resultVariableName(variable: VariableDeclaration | VariableReference | undefined, resolved?: ResolvedVariable): string {
    if (isVariableDeclaration(variable)) {
        return variable.name ?? '';
    }
    return resolved?.name ?? '';
}

/** Validates the whole node. The node cannot run while it is invalid. */
export function validateFtAverageNode(
    node: FtAverageProgramNodeNode,
    resolved?: ResolvedVariable,
    inputs: ResolvedInputs = {},
): ValidationResponse {
    const parameters = node?.parameters;
    if (!parameters || !isMode(parameters.mode)) {
        return invalid('Select what to measure');
    }
    const durationProblem = numberInputProblem(parameters.duration, 'duration', inputs.duration);
    if (durationProblem) {
        return invalid(durationProblem);
    }
    const frequencyProblem = numberInputProblem(parameters.frequency, 'frequency', inputs.frequency);
    if (frequencyProblem) {
        return invalid(frequencyProblem);
    }
    const problem = variableProblem(parameters.variable, parameters.mode, resolved);
    if (problem) {
        return invalid(problem);
    }
    return { isValid: true };
}

function invalid(message: string): ValidationResponse {
    return { isValid: false, errorMessageKey: message };
}

/** Label shown in the program tree. */
export function ftAverageLabel(
    node: FtAverageProgramNodeNode,
    resolved?: ResolvedVariable,
    inputs: ResolvedInputs = {},
): AdvancedTranslatedProgramLabel {
    const parameters = node?.parameters;
    const mode: FtAverageMode = isMode(parameters?.mode) ? parameters.mode : DEFAULT_MODE;
    return [
        {
            type: 'primary',
            translationKey: 'program-node-labels.ft-average-program-node.nodeTitle',
            interpolateParams: { variable: resultVariableName(parameters?.variable, resolved) },
        },
        {
            type: 'secondary',
            translationKey: `program-node-labels.ft-average-program-node.subTitle.${mode}`,
            interpolateParams: {
                duration: labelNumberInput(parameters?.duration, inputs.duration, DEFAULT_DURATION_SECONDS, 's'),
                frequency: labelNumberInput(parameters?.frequency, inputs.frequency, DEFAULT_FREQUENCY_HZ, 'Hz'),
            },
        },
    ];
}

/** Names of the helper variables used by the generated script. They are unique per result variable. */
export function helperNames(variableName: string) {
    const base = `${HELPER_PREFIX}${variableName.replace(/[^A-Za-z0-9_]/g, '_')}`;
    return {
        count: `${base}_count`,
        target: `${base}_target`,
        duration: `${base}_duration`,
        frequency: `${base}_frequency`,
        wait: `${base}_wait`,
        step: `${base}_step`,
        sample: `${base}_sample`,
        sum: (axis: number | null) => (axis === null ? `${base}_sum` : `${base}_sum${axis}`),
    };
}

/** Initial value of the result variable for a mode. */
function initialValue(mode: FtAverageMode): string {
    return mode === 'pose' ? 'p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]' : '0.0';
}

/**
 * Plain-English names of the six values `get_tcp_force()` returns, in the order it returns them.
 * They are used in the explanatory comments of verbose mode.
 */
export const AXIS_MEANINGS: readonly string[] = [
    'the force pushing along the X direction (Fx, in newtons)',
    'the force pushing along the Y direction (Fy, in newtons)',
    'the force pushing along the Z direction (Fz, in newtons)',
    'the twisting force around the X direction (torque Tx, in newton-metres)',
    'the twisting force around the Y direction (torque Ty, in newton-metres)',
    'the twisting force around the Z direction (torque Tz, in newton-metres)',
];

/**
 * Writes a plain-English comment into the script, but only when verbose mode is on. The text is put on one
 * line, because a comment cannot be allowed to wrap onto a line that is not a comment.
 */
export function explain(builder: ScriptBuilder, verbose: boolean, text: string): void {
    if (verbose) {
        builder.comment(text.replace(/\s+/g, ' ').trim());
    }
}

/** Declares a local variable. In verbose mode a comment above it says what the variable is for. */
export function declareLocal(builder: ScriptBuilder, verbose: boolean, name: string, value: string, meaning: string): void {
    explain(builder, verbose, `${name}: ${meaning}`);
    builder.localVariable(name, value);
}

/**
 * Keeps a script variable at or above `min`, and at or below `max` when one is given.
 * In verbose mode each correction is explained.
 */
export function clampVariable(builder: ScriptBuilder, verbose: boolean, variable: string, min: number, max?: number): void {
    builder.ifCondition(`${variable} < ${formatNumber(min)}`);
    explain(builder, verbose, `${variable} is below the lowest allowed value (${formatNumber(min)}), so the lowest allowed value is used instead.`);
    builder.assign(variable, formatNumber(min));
    builder.end();
    if (max !== undefined) {
        builder.ifCondition(`${variable} > ${formatNumber(max)}`);
        explain(builder, verbose, `${variable} is above the highest allowed value (${formatNumber(max)}), so the highest allowed value is used instead.`);
        builder.assign(variable, formatNumber(max));
        builder.end();
    }
}

/**
 * Declares the result variable and the helper variables as globals before the program starts.
 * Declaring the result variable here makes it visible in the variable list before the node has run.
 * In verbose mode every variable gets a comment that says what it means. An invalid node emits nothing.
 */
export function generateFtAveragePreamble(
    node: FtAverageProgramNodeNode,
    resolved?: ResolvedVariable,
    inputs: ResolvedInputs = {},
    verbose = false,
): ScriptBuilder {
    const builder = new ScriptBuilder();
    if (!validateFtAverageNode(node, resolved, inputs).isValid) {
        return builder;
    }
    const { mode, variable } = node.parameters;
    const name = resultVariableName(variable, resolved);
    const helpers = helperNames(name);
    const pose = mode === 'pose';

    explain(
        builder,
        verbose,
        `Force Torque Average, variables for "${name}": these are created once, before the program starts moving, so that they already exist when the node runs later.`,
    );
    explain(
        builder,
        verbose,
        pose
            ? `${name} is the RESULT. When the node has finished it holds six numbers: the average of each of the six force/torque readings, in the order ` +
                  'force X, force Y, force Z, torque X, torque Y, torque Z. A "pose" variable is only used as a convenient box for six numbers, it is not a position. It starts at zero.'
            : `${name} is the RESULT. When the node has finished it holds one number: the average overall force in newtons, as measured by force(). It starts at zero.`,
    );
    builder.globalVariable(name, initialValue(mode));
    declareLocal(builder, verbose, helpers.count, '0', 'how many readings have been taken so far. It counts up from 0 while the node runs.');
    declareLocal(builder, verbose, helpers.target, '0', 'how many readings the node has to take in total (averaging time multiplied by sample rate).');
    declareLocal(builder, verbose, helpers.duration, '0.0', 'the averaging time in seconds, which is how long the node measures for.');
    declareLocal(builder, verbose, helpers.frequency, '0.0', 'the sample rate in readings per second (Hz), which is how often a reading is taken.');
    declareLocal(
        builder,
        verbose,
        helpers.wait,
        '1',
        'how many controller cycles to wait between two readings. The robot controller works in tiny fixed time steps called cycles.',
    );
    declareLocal(builder, verbose, helpers.step, '0', 'counts the controller cycles already waited since the last reading.');
    if (pose) {
        declareLocal(
            builder,
            verbose,
            helpers.sample,
            'p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]',
            'the newest force/torque reading, which holds six numbers. It is replaced by a new reading every time one is taken.',
        );
        for (let axis = 0; axis < POSE_AXIS_COUNT; axis++) {
            declareLocal(
                builder,
                verbose,
                helpers.sum(axis),
                '0.0',
                `the running total of all readings of ${AXIS_MEANINGS[axis]}. Dividing it by the number of readings at the end gives the average.`,
            );
        }
    } else {
        declareLocal(
            builder,
            verbose,
            helpers.sum(null),
            '0.0',
            'the running total of all force readings. Dividing it by the number of readings at the end gives the average.',
        );
    }
    return builder;
}

/**
 * Generates the script that samples the force sensor and stores the average in the result variable.
 *
 * The node takes `duration * frequency` samples, rounded and never fewer than one. The duration and the
 * frequency are read when the node runs, because they can come from a variable or an expression. They are
 * kept inside the limits of the number fields, so a variable cannot make the node divide by zero or run
 * for hours. Between two samples the node waits a whole number of controller cycles (`sync()`), derived
 * from the controller step time at run time, so the spacing is deterministic. The node finishes when the
 * last sample has been taken. An invalid node emits nothing.
 *
 * In verbose mode the script also carries plain-English comments that explain what every line or group of
 * lines does. They are comments only, so the script behaves exactly the same with or without them.
 */
export function generateFtAverageScript(
    node: FtAverageProgramNodeNode,
    resolved?: ResolvedVariable,
    inputs: ResolvedInputs = {},
    verbose = false,
): ScriptBuilder {
    const builder = new ScriptBuilder();
    if (!validateFtAverageNode(node, resolved, inputs).isValid) {
        return builder;
    }
    const parameters = node.parameters;
    const name = resultVariableName(parameters.variable, resolved);
    const helpers = helperNames(name);
    const pose = parameters.mode === 'pose';
    const axes = Array.from({ length: POSE_AXIS_COUNT }, (_, axis) => axis);
    const durationText = describeNumberInput(parameters.duration, inputs.duration, DEFAULT_DURATION_SECONDS);
    const frequencyText = describeNumberInput(parameters.frequency, inputs.frequency, DEFAULT_FREQUENCY_HZ);

    builder.comment(
        // An expression is typed by the user, so it is put on one line to keep it inside the comment.
        `Force Torque Moving Average: ${name} = average of ${pose ? 'get_tcp_force()' : 'force()'} ` +
            `over ${durationText} s at ${frequencyText} Hz`.replace(/\s+/g, ' '),
    );

    explain(
        builder,
        verbose,
        `What this node does, in short: it reads the robot's force sensor again and again for ${durationText} seconds, ${frequencyText} times per second. ` +
            `It adds all the readings up and divides the total by the number of readings. That average is stored in ${name}.`,
    );

    // STEP 1. Read the duration and the frequency now and keep them within the limits of the number fields.
    explain(builder, verbose, 'STEP 1 - Read the settings. They are read now, while the node runs, because they may come from a variable or a calculation whose value can change.');
    explain(builder, verbose, `${helpers.duration} gets the averaging time in seconds.`);
    builder.assign(helpers.duration, numberExpression(parameters.duration, inputs.duration));
    explain(builder, verbose, `${helpers.frequency} gets the sample rate in readings per second.`);
    builder.assign(helpers.frequency, numberExpression(parameters.frequency, inputs.frequency));
    explain(
        builder,
        verbose,
        `Keep the averaging time between 0 and ${MAX_DURATION_SECONDS} seconds. A value outside that range is replaced by the nearest allowed value.`,
    );
    clampVariable(builder, verbose, helpers.duration, 0, MAX_DURATION_SECONDS);
    explain(
        builder,
        verbose,
        `Keep the sample rate between ${MIN_FREQUENCY_HZ} and ${MAX_FREQUENCY_HZ} readings per second. This also makes sure the script can never divide by zero.`,
    );
    clampVariable(builder, verbose, helpers.frequency, MIN_FREQUENCY_HZ, MAX_FREQUENCY_HZ);

    // STEP 2. Number of samples, at least one.
    explain(
        builder,
        verbose,
        'STEP 2 - Work out how many readings to take: averaging time multiplied by sample rate. ' +
            'For example 2 seconds at 100 readings per second is 200 readings. floor(x + 0.5) rounds x to the nearest whole number.',
    );
    builder.assign(helpers.target, `floor(${helpers.duration} * ${helpers.frequency} + 0.5)`);
    builder.ifCondition(`${helpers.target} < 1`);
    explain(builder, verbose, 'The calculation gave less than one reading (the time was very short), so take one reading anyway. There must be something to average.');
    builder.assign(helpers.target, '1');
    builder.end();

    // STEP 3. Reset the accumulators so the node can run more than once.
    explain(
        builder,
        verbose,
        'STEP 3 - Start from zero. The counter and the running totals are cleared so the node gives the right answer every time it runs, for example when it is inside a loop.',
    );
    builder.assign(helpers.count, '0');
    if (pose) {
        explain(builder, verbose, 'Clear the running total of each of the six force/torque values.');
        axes.forEach((axis) => builder.assign(helpers.sum(axis), '0.0'));
    } else {
        explain(builder, verbose, 'Clear the running total of the force.');
        builder.assign(helpers.sum(null), '0.0');
    }

    // STEP 4. Controller cycles between two samples, at least one.
    explain(
        builder,
        verbose,
        'STEP 4 - Work out how long to pause between two readings. The robot controller works in tiny fixed time steps called cycles. ' +
            '1 divided by the sample rate is the time between readings in seconds, and get_steptime() is the length of one cycle in seconds. ' +
            'Dividing the first by the second gives the number of cycles to wait, rounded to a whole number.',
    );
    builder.assign(helpers.wait, `floor((1.0 / ${helpers.frequency}) / get_steptime() + 0.5)`);
    builder.ifCondition(`${helpers.wait} < 1`);
    explain(builder, verbose, 'The robot cannot take readings faster than once per cycle, so wait at least one cycle.');
    builder.assign(helpers.wait, '1');
    builder.end();

    // STEP 5. Take the samples.
    explain(builder, verbose, `STEP 5 - Take the readings. Everything inside this loop is repeated until ${helpers.count} reaches ${helpers.target}.`);
    builder.beginWhile(`${helpers.count} < ${helpers.target}`);
    if (pose) {
        explain(builder, verbose, `Ask the robot for the force and torque it feels right now on all six axes (get_tcp_force()) and keep them in ${helpers.sample}.`);
        builder.assign(helpers.sample, 'get_tcp_force()');
        explain(
            builder,
            verbose,
            `Add each of the six new numbers to its running total. ${helpers.sample}[0] to ${helpers.sample}[5] are force X, force Y, force Z, torque X, torque Y and torque Z.`,
        );
        axes.forEach((axis) => builder.assign(helpers.sum(axis), `${helpers.sum(axis)} + ${helpers.sample}[${axis}]`));
    } else {
        explain(builder, verbose, `Ask the robot for the overall force it feels right now (force(), in newtons) and add it to the running total ${helpers.sum(null)}.`);
        builder.assign(helpers.sum(null), `${helpers.sum(null)} + force()`);
    }
    explain(builder, verbose, 'One more reading has been taken, so count it.');
    builder.assign(helpers.count, `${helpers.count} + 1`);
    // No need to wait after the last sample.
    explain(builder, verbose, 'Only pause if more readings are still needed. After the last reading there is nothing to wait for, so the program can carry on at once.');
    builder.ifCondition(`${helpers.count} < ${helpers.target}`);
    explain(builder, verbose, 'Start counting the waited cycles from zero.');
    builder.assign(helpers.step, '0');
    explain(builder, verbose, `Repeat the next lines once for every controller cycle that has to be waited (${helpers.wait} cycles).`);
    builder.beginWhile(`${helpers.step} < ${helpers.wait}`);
    explain(builder, verbose, 'One more cycle is about to be waited, so count it.');
    builder.assign(helpers.step, `${helpers.step} + 1`);
    explain(builder, verbose, 'sync() pauses this script until the next controller cycle starts. This is what makes each pause exactly one cycle long.');
    builder.sync();
    builder.end();
    builder.end();
    explain(builder, verbose, 'End of the readings loop. If more readings are needed, the script jumps back to the start of the loop.');
    builder.end();

    // STEP 6. Store the average.
    if (pose) {
        explain(
            builder,
            verbose,
            `STEP 6 - All readings are taken. Divide each running total by the number of readings (${helpers.count}) to get the six averages, and store them in ${name}, ` +
                'in the order force X, force Y, force Z, torque X, torque Y, torque Z.',
        );
        const averages = axes.map((axis) => `${helpers.sum(axis)} / ${helpers.count}`).join(', ');
        builder.assign(name, `p[${averages}]`);
    } else {
        explain(
            builder,
            verbose,
            `STEP 6 - All readings are taken. Divide the running total by the number of readings (${helpers.count}) to get the average force, and store it in ${name}. ` +
                'The rest of the program can now use this number.',
        );
        builder.assign(name, `${helpers.sum(null)} / ${helpers.count}`);
    }
    return builder;
}

/**
 * The shape of a node loaded from a saved program, which may be incomplete.
 * Version 1.0.0 saved `durationSeconds` and `frequencyHz` as plain numbers.
 */
type LoadedNode =
    | { parameters?: Partial<FtAverageProgramNodeParameters> & { durationSeconds?: unknown; frequencyHz?: unknown } }
    | undefined;

/**
 * Builds a complete node from a loaded one. Missing or invalid parameters get their defaults.
 * A variable already on the node is kept, otherwise `variable` is used.
 */
export function normalizeFtAverageNode(loaded: LoadedNode, variable: VariableDeclaration | VariableReference): FtAverageProgramNodeNode {
    const parameters = loaded?.parameters ?? {};
    const existing = parameters.variable;
    return {
        type: FT_AVERAGE_PROGRAM_NODE_TYPE,
        version: FT_AVERAGE_PROGRAM_NODE_VERSION,
        lockChildren: false,
        allowsChildren: false,
        parameters: {
            mode: isMode(parameters.mode) ? parameters.mode : DEFAULT_MODE,
            duration: normalizeNumberInput(parameters.duration ?? parameters.durationSeconds, 'duration', DEFAULT_DURATION_SECONDS),
            frequency: normalizeNumberInput(parameters.frequency ?? parameters.frequencyHz, 'frequency', DEFAULT_FREQUENCY_HZ),
            variable: isVariableDeclaration(existing) || isVariableReference(existing) ? existing : variable,
        },
    };
}
