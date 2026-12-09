import { VariableDeclaration, VariableReference } from '@universal-robots/contribution-api';
import {
    averageFunctionName,
    checkDuration,
    checkFrequency,
    describeNumberInput,
    labelNumberInput,
    formatNumber,
    ftAverageLabel,
    generateFtAverageFunctions,
    generateFtAveragePreamble,
    generateFtAverageScript,
    helperNames,
    isNumberInput,
    isVariableName,
    MAX_DURATION_SECONDS,
    MAX_FREQUENCY_HZ,
    MIN_FREQUENCY_HZ,
    normalizeFtAverageNode,
    normalizeNumberInput,
    numberExpression,
    numberInputProblem,
    parseNumber,
    ResolvedVariable,
    validateFtAverageNode,
    valueInput,
    variableProblem,
    variableTypeForMode,
} from './ft-average-program-node.logic';
import { FT_AVERAGE_PROGRAM_NODE_TYPE, FtAverageMode, FtAverageProgramNodeNode, FtNumberInput } from './ft-average-program-node.node';

function declaration(name: string, valueType: VariableDeclaration['valueType'] = 'float'): VariableDeclaration {
    return { id: `id-${name}`, name, valueType, _IDENTIFIER: 'VariableDeclaration' };
}

function reference(id = 'ref-1'): VariableReference {
    return { id, _IDENTIFIER: 'VariableReference' };
}

/** A number taken from a variable. */
function variableInput(name = 'my_time', id = 'ref-time'): FtNumberInput {
    return { selectedType: 'VARIABLE', value: name, reference: reference(id) };
}

/** A number written as an expression. */
function expressionInput(text: string): FtNumberInput {
    return { selectedType: 'EXPRESSION', value: text };
}

const NUMBER_VARIABLE: ResolvedVariable = { name: 'my_time', valueType: 'float' };

function node(
    mode: FtAverageMode,
    overrides: Partial<FtAverageProgramNodeNode['parameters']> = {},
): FtAverageProgramNodeNode {
    return {
        type: FT_AVERAGE_PROGRAM_NODE_TYPE,
        version: '1.1.0',
        parameters: {
            mode,
            duration: valueInput(1),
            frequency: valueInput(100),
            variable: declaration('avg', variableTypeForMode(mode)),
            ...overrides,
        },
    };
}

/** The generated script without indentation, one statement per entry. */
function lines(script: string): string[] {
    return script
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

/**
 * Runs a generated script the way the controller would, so the tests can check the averages and not only the
 * text. The script is translated line by line to JavaScript. Only the parts of URScript the generator writes
 * are translated. `sync()` only counts the controller cycles waited. Returns the variables of the script.
 */
function run(script: string, sensors: { force?: () => number; tcpForce?: () => number[] } = {}, stepTime = 0.002) {
    let syncs = 0;
    const translated = lines(script)
        .map((line) => {
            if (line.startsWith('#')) {
                return '';
            }
            if (line === 'end') {
                return '}';
            }
            if (line === 'sync()') {
                return 'sync();';
            }
            return line
                .replace(/^(?:local|global) /, 'var ')
                .replace(/^def (\w+)\((.*)\):$/, 'function $1($2) {')
                .replace(/^(if|while) \((.*)\):$/, '$1 ($2) {')
                .replace(/\bp\[/g, '[');
        })
        .join('\n');
    // eslint-disable-next-line no-new-func
    const variables = new Function(
        'floor',
        'get_steptime',
        'force',
        'get_tcp_force',
        'sync',
        `${translated}\nreturn { read: (name) => eval(name) };`,
    )(
        Math.floor,
        () => stepTime,
        () => sensors.force?.(),
        () => sensors.tcpForce?.(),
        () => syncs++,
    );
    return { read: (name: string): unknown => variables.read(name), syncs: () => syncs };
}

/** A sensor that reads 1, 2, 3 and so on, one value for every reading taken. */
function counting(): () => number {
    let count = 0;
    return () => ++count;
}

describe('ft-average-program-node.logic', () => {
    describe('numbers', () => {
        it('parses numbers and rejects everything else', () => {
            expect(parseNumber('2.5')).toBe(2.5);
            expect(parseNumber(' 10 ')).toBe(10);
            expect(parseNumber(3)).toBe(3);
            expect(parseNumber('')).toBeUndefined();
            expect(parseNumber('abc')).toBeUndefined();
            expect(parseNumber(NaN)).toBeUndefined();
            expect(parseNumber(Infinity)).toBeUndefined();
            expect(parseNumber(undefined)).toBeUndefined();
        });

        it('formats plain decimal literals without exponents', () => {
            expect(formatNumber(0.01)).toBe('0.01');
            expect(formatNumber(2)).toBe('2.0');
            expect(formatNumber(100)).toBe('100.0');
            expect(formatNumber(0.0000001)).toBe('0.0');
        });

        it('accepts a duration greater than zero up to the maximum', () => {
            expect(checkDuration(0.5)).toBeNull();
            expect(checkDuration('2')).toBeNull();
            expect(checkDuration(MAX_DURATION_SECONDS)).toBeNull();
            expect(checkDuration(0)).toBe('too-small');
            expect(checkDuration(-1)).toBe('too-small');
            expect(checkDuration(MAX_DURATION_SECONDS + 1)).toBe('too-large');
            expect(checkDuration('x')).toBe('not-a-number');
        });

        it('accepts a frequency within the limits', () => {
            expect(checkFrequency(MIN_FREQUENCY_HZ)).toBeNull();
            expect(checkFrequency(MAX_FREQUENCY_HZ)).toBeNull();
            expect(checkFrequency(MIN_FREQUENCY_HZ / 2)).toBe('too-small');
            expect(checkFrequency(MAX_FREQUENCY_HZ + 1)).toBe('too-large');
            expect(checkFrequency('')).toBe('not-a-number');
        });

    });

    describe('number inputs', () => {
        it('recognises the shape of a stored number', () => {
            expect(isNumberInput(valueInput(1))).toBeTrue();
            expect(isNumberInput(variableInput())).toBeTrue();
            expect(isNumberInput(expressionInput('2 * x'))).toBeTrue();
            expect(isNumberInput(5)).toBeFalse();
            expect(isNumberInput(undefined)).toBeFalse();
            expect(isNumberInput({ selectedType: 'OTHER', value: 1 })).toBeFalse();
        });

        it('checks a typed value against the limits of its field', () => {
            expect(numberInputProblem(valueInput(2), 'duration')).toBeUndefined();
            expect(numberInputProblem(valueInput(0), 'duration')).toContain('Averaging time');
            expect(numberInputProblem(valueInput(0), 'frequency')).toContain('Frequency');
            expect(numberInputProblem(valueInput(50), 'frequency')).toBeUndefined();
            expect(numberInputProblem(undefined, 'duration')).toContain('missing');
        });

        it('checks a variable using its resolved description', () => {
            expect(numberInputProblem(variableInput(), 'duration', NUMBER_VARIABLE)).toBeUndefined();
            expect(numberInputProblem(variableInput(), 'duration', { ...NUMBER_VARIABLE, valueType: 'integer' })).toBeUndefined();
            expect(numberInputProblem(variableInput(), 'duration')).toContain('not found');
            expect(numberInputProblem({ selectedType: 'VARIABLE', value: 'x' }, 'duration', NUMBER_VARIABLE)).toContain('not found');
            expect(numberInputProblem(variableInput(), 'duration', { ...NUMBER_VARIABLE, isDeleted: true })).toContain('deleted');
            expect(numberInputProblem(variableInput(), 'duration', { ...NUMBER_VARIABLE, isSuppressed: true })).toContain('suppressed');
            expect(numberInputProblem(variableInput(), 'duration', { ...NUMBER_VARIABLE, valueType: 'pose' })).toContain('number');
        });

        it('accepts any non-empty expression', () => {
            expect(numberInputProblem(expressionInput('2 * x'), 'duration')).toBeUndefined();
            expect(numberInputProblem(expressionInput('  '), 'duration')).toContain('expression');
        });

        it('describes a number for the label', () => {
            expect(describeNumberInput(valueInput(2.5), undefined, 1)).toBe('2.5');
            expect(describeNumberInput(variableInput(), { name: 'renamed', valueType: 'float' }, 1)).toBe('renamed');
            expect(describeNumberInput(variableInput('old_name'), undefined, 1)).toBe('old_name');
            expect(describeNumberInput(expressionInput(' 2 * x '), undefined, 1)).toBe('2 * x');
            expect(describeNumberInput(undefined, undefined, 1)).toBe('1');
        });

        it('writes a number as URScript', () => {
            expect(numberExpression(valueInput(2), undefined)).toBe('2.0');
            expect(numberExpression(variableInput(), NUMBER_VARIABLE)).toBe('my_time');
            expect(numberExpression(expressionInput('x + 1'))).toBe('(x + 1)');
        });

        it('turns a number saved by version 1.0.0 into a typed value', () => {
            expect(normalizeNumberInput(2, 'duration', 1)).toEqual(valueInput(2));
            expect(normalizeNumberInput('20', 'frequency', 100)).toEqual(valueInput(20));
            expect(normalizeNumberInput(-3, 'duration', 1)).toEqual(valueInput(1));
            expect(normalizeNumberInput(undefined, 'frequency', 100)).toEqual(valueInput(100));
            expect(normalizeNumberInput(valueInput(9999), 'frequency', 100)).toEqual(valueInput(100));
        });

        it('keeps a variable or an expression as it is', () => {
            expect(normalizeNumberInput(variableInput(), 'duration', 1)).toEqual(variableInput());
            expect(normalizeNumberInput(expressionInput('x'), 'duration', 1)).toEqual(expressionInput('x'));
        });
    });

    describe('variables', () => {
        it('maps each mode to its variable type', () => {
            expect(variableTypeForMode('scalar')).toBe('float');
            expect(variableTypeForMode('pose')).toBe('pose');
        });

        it('accepts identifiers only', () => {
            expect(isVariableName('force_avg')).toBeTrue();
            expect(isVariableName('_x1')).toBeTrue();
            expect(isVariableName('1x')).toBeFalse();
            expect(isVariableName('a b')).toBeFalse();
            expect(isVariableName('')).toBeFalse();
        });

        it('checks a declaration against the mode', () => {
            expect(variableProblem(declaration('a', 'float'), 'scalar')).toBeUndefined();
            expect(variableProblem(declaration('a', 'pose'), 'pose')).toBeUndefined();
            expect(variableProblem(declaration('a', 'pose'), 'scalar')).toContain('float');
            expect(variableProblem(declaration('a b', 'float'), 'scalar')).toContain('valid variable name');
            expect(variableProblem(undefined, 'scalar')).toBe('Select a variable');
        });

        it('checks a reference using its resolved description', () => {
            const ok: ResolvedVariable = { name: 'x', valueType: 'pose' };
            expect(variableProblem(reference(), 'pose', ok)).toBeUndefined();
            expect(variableProblem(reference(), 'pose')).toBe('Variable not found');
            expect(variableProblem(reference(), 'pose', { ...ok, isDeleted: true })).toBe('Variable is deleted');
            expect(variableProblem(reference(), 'pose', { ...ok, isSuppressed: true })).toBe('Variable is suppressed');
            expect(variableProblem(reference(), 'scalar', ok)).toContain('float');
        });
    });

    describe('validateFtAverageNode', () => {
        it('accepts a complete node in each mode', () => {
            expect(validateFtAverageNode(node('scalar')).isValid).toBeTrue();
            expect(validateFtAverageNode(node('pose')).isValid).toBeTrue();
        });

        it('rejects an invalid duration, frequency or variable', () => {
            expect(validateFtAverageNode(node('scalar', { duration: valueInput(0) })).isValid).toBeFalse();
            expect(validateFtAverageNode(node('scalar', { frequency: valueInput(1000) })).isValid).toBeFalse();
            expect(validateFtAverageNode(node('scalar', { variable: declaration('avg', 'pose') })).isValid).toBeFalse();
        });

        it('accepts a resolved reference of the right type', () => {
            const withReference = node('pose', { variable: reference() });
            expect(validateFtAverageNode(withReference).isValid).toBeFalse();
            expect(validateFtAverageNode(withReference, { name: 'target', valueType: 'pose' }).isValid).toBeTrue();
        });

        it('checks a duration and frequency taken from a variable or an expression', () => {
            const fromVariable = node('scalar', { duration: variableInput(), frequency: expressionInput('2 * rate') });
            expect(validateFtAverageNode(fromVariable).isValid).toBeFalse();
            expect(validateFtAverageNode(fromVariable, undefined, { duration: NUMBER_VARIABLE }).isValid).toBeTrue();
            expect(
                validateFtAverageNode(fromVariable, undefined, { duration: { ...NUMBER_VARIABLE, valueType: 'pose' } }).isValid,
            ).toBeFalse();
            expect(validateFtAverageNode(node('scalar', { frequency: expressionInput('') })).isValid).toBeFalse();
        });
    });

    describe('label', () => {
        it('names the variable and describes the measurement', () => {
            const [primary, secondary] = ftAverageLabel(node('scalar', { duration: valueInput(2), frequency: valueInput(50) }));
            expect(primary.interpolateParams).toEqual({ variable: 'avg' });
            expect(secondary.translationKey).toBe('program-node-labels.ft-average-program-node.subTitle.scalar');
            expect(secondary.interpolateParams).toEqual({ duration: '2s', frequency: '50Hz' });
            expect(ftAverageLabel(node('pose'))[1].translationKey).toContain('subTitle.pose');
        });

        it('shows the variable or expression a number is taken from', () => {
            const [, secondary] = ftAverageLabel(node('scalar', { duration: variableInput(), frequency: expressionInput('2 * rate') }), undefined, {
                duration: { name: 'renamed', valueType: 'float' },
            });
            expect(secondary.interpolateParams).toEqual({ duration: 'renamed (s)', frequency: '2 * rate (Hz)' });
        });

        it('joins a typed number to its unit and puts the unit of a variable or expression in parentheses', () => {
            expect(labelNumberInput(valueInput(1), undefined, 1, 's')).toBe('1s');
            expect(labelNumberInput(undefined, undefined, 100, 'Hz')).toBe('100Hz');
            expect(labelNumberInput(variableInput(), NUMBER_VARIABLE, 1, 's')).toBe('my_time (s)');
            expect(labelNumberInput(expressionInput('rate * 2'), undefined, 100, 'Hz')).toBe('rate * 2 (Hz)');
        });

        it('uses the resolved name of a referenced variable', () => {
            const [primary] = ftAverageLabel(node('pose', { variable: reference() }), { name: 'target', valueType: 'pose' });
            expect(primary.interpolateParams).toEqual({ variable: 'target' });
        });
    });

    describe('generateFtAverageScript', () => {
        it('calls the shared function of the scalar mode with the duration and the frequency', () => {
            const script = lines(generateFtAverageScript(node('scalar', { duration: valueInput(2), frequency: valueInput(50) })).getScript());
            expect(script[script.length - 1]).toBe('avg = ft_average_scalar(2.0, 50.0)');
            // The script of the node is a call, not the whole averaging script.
            const statements = script.filter((line) => !line.startsWith('#')).join('\n');
            expect(statements).not.toContain('force()');
            expect(statements).not.toContain('while');
        });

        it('calls the shared function of the pose mode', () => {
            const script = lines(generateFtAverageScript(node('pose', { duration: valueInput(0.5), frequency: valueInput(10) })).getScript());
            expect(script[script.length - 1]).toBe('avg = ft_average_pose(0.5, 10.0)');
            expect(script.filter((line) => !line.startsWith('#')).join('\n')).not.toContain('get_tcp_force');
        });

        it('only writes a comment and the call for every node', () => {
            for (const mode of ['scalar', 'pose'] as FtAverageMode[]) {
                const script = lines(generateFtAverageScript(node(mode)).getScript());
                expect(script.length).toBe(2);
                expect(script[0].startsWith('# Force Torque Moving Average: avg = average of')).toBeTrue();
            }
        });

        it('calls the same function for every node of a mode, whatever its variable', () => {
            const first = lines(generateFtAverageScript(node('scalar')).getScript()).pop() as string;
            const second = lines(
                generateFtAverageScript(node('scalar', { variable: declaration('other') }), undefined, {}).getScript(),
            ).pop() as string;
            expect(first).toBe('avg = ft_average_scalar(1.0, 100.0)');
            expect(second).toBe('other = ft_average_scalar(1.0, 100.0)');
        });

        it('passes a duration and frequency taken from a variable or an expression when the node runs', () => {
            const script = lines(
                generateFtAverageScript(
                    node('scalar', { duration: variableInput(), frequency: expressionInput('rate * 2') }),
                    undefined,
                    { duration: NUMBER_VARIABLE },
                ).getScript(),
            );
            expect(script[script.length - 1]).toBe('avg = ft_average_scalar(my_time, (rate * 2))');
            expect(script.join('\n')).toContain('# Force Torque Moving Average: avg = average of force() over my_time s at rate * 2 Hz');
        });

        it('puts an expression on one line in the comment and in the call', () => {
            const script = generateFtAverageScript(node('scalar', { duration: expressionInput('a\n+ b') })).getScript();
            expect(script).toContain('over a + b s');
            expect(lines(script)[1]).toBe('avg = ft_average_scalar((a + b), 100.0)');
        });

        it('uses the resolved name of a referenced variable', () => {
            const script = lines(
                generateFtAverageScript(node('scalar', { variable: reference() }), { name: 'my_force', valueType: 'float' }).getScript(),
            );
            expect(script[script.length - 1]).toBe('my_force = ft_average_scalar(1.0, 100.0)');
        });

        it('emits nothing for an invalid node', () => {
            expect(generateFtAverageScript(node('scalar', { duration: valueInput(-1) })).getScript().trim()).toBe('');
            expect(generateFtAverageScript(node('scalar', { frequency: variableInput() })).getScript().trim()).toBe('');
            expect(generateFtAverageScript(node('pose', { variable: reference() })).getScript().trim()).toBe('');
        });
    });

    describe('generateFtAveragePreamble', () => {
        it('declares a float result for the scalar mode and nothing else', () => {
            // The result variable must be global so the program can use it.
            expect(lines(generateFtAveragePreamble(node('scalar')).getScript())).toEqual(['global avg = 0.0']);
        });

        it('declares a pose result for the pose mode and nothing else', () => {
            expect(lines(generateFtAveragePreamble(node('pose')).getScript())).toEqual(['global avg = p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]']);
        });

        it('does not define the averaging function, which is shared by all nodes', () => {
            for (const mode of ['scalar', 'pose'] as FtAverageMode[]) {
                expect(generateFtAveragePreamble(node(mode)).getScript()).not.toContain('def ');
            }
        });

        it('declares the referenced variable by its resolved name', () => {
            const script = lines(generateFtAveragePreamble(node('scalar', { variable: reference() }), { name: 'my_force', valueType: 'float' }).getScript());
            expect(script).toEqual(['global my_force = 0.0']);
        });

        it('emits nothing for an invalid node', () => {
            expect(generateFtAveragePreamble(node('scalar', { frequency: valueInput(0) })).getScript().trim()).toBe('');
        });
    });

    describe('generateFtAverageFunctions', () => {
        const SCALAR_HEADER = 'def ft_average_scalar(ftavg_duration,ftavg_frequency):';
        const POSE_HEADER = 'def ft_average_pose(ftavg_duration,ftavg_frequency):';

        /** The lines of the function with this header, up to and including its closing `end`. */
        function functionBody(script: string[], header: string): string[] {
            const start = script.indexOf(header);
            expect(start).toBeGreaterThan(-1);
            let depth = 0;
            for (let position = start; position < script.length; position++) {
                if (/^(def|if|while)\b/.test(script[position])) {
                    depth++;
                } else if (script[position] === 'end' && --depth === 0) {
                    return script.slice(start, position + 1);
                }
            }
            throw new Error(`The function ${header} is not closed`);
        }

        const functions = () => lines(generateFtAverageFunctions().getScript());

        it('defines one function for each mode, once', () => {
            const script = functions();
            expect(script.filter((line) => line.startsWith('def '))).toEqual([SCALAR_HEADER, POSE_HEADER]);
            expect(averageFunctionName('scalar')).toBe('ft_average_scalar');
            expect(averageFunctionName('pose')).toBe('ft_average_pose');
        });

        it('defines the function that averages force() for the scalar mode', () => {
            const script = functionBody(functions(), SCALAR_HEADER);
            expect(script).toContain('local ftavg_count = 0');
            expect(script).toContain('local ftavg_sum = 0.0');
            expect(script).toContain('ftavg_target = floor(ftavg_duration * ftavg_frequency + 0.5)');
            expect(script).toContain('ftavg_wait = floor((1.0 / ftavg_frequency) / get_steptime() + 0.5)');
            expect(script).toContain('while (ftavg_count < ftavg_target):');
            expect(script).toContain('ftavg_sum = ftavg_sum + force()');
            expect(script).toContain('sync()');
            // The function ends by handing the average back.
            expect(script.slice(-2)).toEqual(['return ftavg_sum / ftavg_count', 'end']);
            expect(script.join('\n')).not.toContain('get_tcp_force');
        });

        it('defines the function that averages every axis of get_tcp_force() for the pose mode', () => {
            const script = functionBody(functions(), POSE_HEADER);
            expect(script).toContain('local ftavg_sample = p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]');
            expect(script).toContain('ftavg_sample = get_tcp_force()');
            for (let axis = 0; axis < 6; axis++) {
                expect(script).toContain(`local ftavg_sum${axis} = 0.0`);
                expect(script).toContain(`ftavg_sum${axis} = ftavg_sum${axis} + ftavg_sample[${axis}]`);
            }
            expect(script.slice(-2)).toEqual([
                'return p[ftavg_sum0 / ftavg_count, ftavg_sum1 / ftavg_count, ftavg_sum2 / ftavg_count, ' +
                    'ftavg_sum3 / ftavg_count, ftavg_sum4 / ftavg_count, ftavg_sum5 / ftavg_count]',
                'end',
            ]);
            expect(script.join('\n')).not.toContain('+ force()');
        });

        it('balances every block', () => {
            const script = functions();
            const opened = script.filter((line) => /^(def|if|while)\b/.test(line)).length;
            const closed = script.filter((line) => line === 'end').length;
            expect(closed).toBe(opened);
        });

        it('keeps the duration and frequency inside the limits when a function runs', () => {
            for (const header of [SCALAR_HEADER, POSE_HEADER]) {
                const script = functionBody(functions(), header);
                const at = (line: string) => script.indexOf(line);
                for (const [variable, min, max] of [
                    ['ftavg_duration', '0.0', '3600.0'],
                    ['ftavg_frequency', '0.1', '500.0'],
                ]) {
                    const low = at(`if (${variable} < ${min}):`);
                    const high = at(`if (${variable} > ${max}):`);
                    expect(low).toBeGreaterThan(-1);
                    expect(script[low + 1]).toBe(`${variable} = ${min}`);
                    expect(high).toBeGreaterThan(-1);
                    expect(script[high + 1]).toBe(`${variable} = ${max}`);
                }
                // The limits are applied before the number of samples and the wait are worked out.
                expect(at('if (ftavg_frequency > 500.0):')).toBeLessThan(at('ftavg_target = floor(ftavg_duration * ftavg_frequency + 0.5)'));
                expect(script).toContain('if (ftavg_target < 1):');
            }
        });

        it('declares every helper a function assigns, either as a parameter or as a local variable', () => {
            for (const header of [SCALAR_HEADER, POSE_HEADER]) {
                const script = functionBody(functions(), header);
                const helpers = script.map((line) => /^(ftavg_\w+) =/.exec(line)?.[1]).filter((name): name is string => !!name);
                expect(helpers.length).toBeGreaterThan(0);
                for (const helper of helpers) {
                    expect(header.includes(helper) || script.some((line) => line.startsWith(`local ${helper} =`))).toBeTrue();
                }
            }
        });

        it('keeps the helpers local, so no variable of the program is touched', () => {
            const script = functions();
            expect(script.filter((line) => /^global /.test(line))).toEqual([]);
            // Everything between the functions is a comment, so nothing runs when they are only defined.
            expect(script.filter((line) => line === 'end').length).toBeGreaterThan(0);
        });

        it('defines the function every node calls', () => {
            const definitions = generateFtAverageFunctions().getScript();
            for (const mode of ['scalar', 'pose'] as FtAverageMode[]) {
                const call = lines(generateFtAverageScript(node(mode)).getScript()).pop() as string;
                const called = /= (\w+)\(/.exec(call)?.[1] as string;
                expect(definitions).toContain(`def ${called}(`);
            }
        });
    });

    describe('verbose mode', () => {
        const modes: FtAverageMode[] = ['scalar', 'pose'];

        /** Every statement of a script, which is every line that is not a comment. */
        function statements(script: string): string[] {
            return lines(script).filter((line) => !line.startsWith('#'));
        }

        function preamble(mode: FtAverageMode, verbose: boolean): string {
            return generateFtAveragePreamble(node(mode), undefined, {}, verbose).getScript();
        }

        function body(mode: FtAverageMode, verbose: boolean): string {
            return generateFtAverageScript(node(mode), undefined, {}, verbose).getScript();
        }

        function definitions(verbose: boolean): string {
            return generateFtAverageFunctions(verbose).getScript();
        }

        it('is off unless it is asked for', () => {
            for (const mode of modes) {
                expect(generateFtAveragePreamble(node(mode)).getScript()).toBe(preamble(mode, false));
                expect(generateFtAverageScript(node(mode)).getScript()).toBe(body(mode, false));
            }
            expect(generateFtAverageFunctions().getScript()).toBe(definitions(false));
        });

        it('adds comments and nothing else, so the program does exactly the same', () => {
            for (const mode of modes) {
                expect(statements(preamble(mode, true))).toEqual(statements(preamble(mode, false)));
                expect(statements(body(mode, true))).toEqual(statements(body(mode, false)));
            }
            expect(statements(definitions(true))).toEqual(statements(definitions(false)));
        });

        it('adds a lot of comments to the functions and one to the call, and none to an invalid node', () => {
            const quiet = lines(definitions(false)).filter((line) => line.startsWith('#')).length;
            const talkative = lines(definitions(true)).filter((line) => line.startsWith('#')).length;
            expect(talkative).toBeGreaterThan(quiet + 30);
            for (const mode of modes) {
                expect(lines(body(mode, true)).filter((line) => line.startsWith('#')).length).toBeGreaterThan(
                    lines(body(mode, false)).filter((line) => line.startsWith('#')).length,
                );
            }
            const invalid = node('scalar', { frequency: valueInput(0) });
            expect(generateFtAverageScript(invalid, undefined, {}, true).getScript().trim()).toBe('');
            expect(generateFtAveragePreamble(invalid, undefined, {}, true).getScript().trim()).toBe('');
        });

        it('explains every variable of the functions on the line above the place where it is declared', () => {
            const script = lines(definitions(true));
            const declarations = script.filter((line) => /^local /.test(line));
            expect(declarations.length).toBeGreaterThan(10);
            script.forEach((line, position) => {
                if (!/^local /.test(line)) {
                    return;
                }
                const name = /^local (\w+) =/.exec(line)?.[1] as string;
                // The helper is named in the comment, followed by what it means.
                expect(script[position - 1]).toMatch(new RegExp(`^# ${name}: .{20,}`));
            });
        });

        it('explains the result variable where it is declared', () => {
            const scalar = lines(preamble('scalar', true));
            expect(scalar[scalar.indexOf('global avg = 0.0') - 1]).toContain('avg is the RESULT');
            expect(scalar[scalar.indexOf('global avg = 0.0') - 1]).toContain('newtons');
            const pose = lines(preamble('pose', true));
            const declaration = pose.indexOf('global avg = p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]');
            expect(pose[declaration - 1]).toContain('avg is the RESULT');
            expect(pose[declaration - 1]).toContain('six numbers');
        });

        it('explains each function above its definition and the call in the node', () => {
            const script = lines(definitions(true));
            script.forEach((line, position) => {
                if (line.startsWith('def ')) {
                    expect(script[position - 1]).toContain('function for');
                }
            });
            expect(body('scalar', true)).toContain('it calls ft_average_scalar, which is defined once');
            expect(body('pose', true)).toContain('it calls ft_average_pose, which is defined once');
        });

        it('names what each of the six axes is in the totals of the pose', () => {
            const script = definitions(true);
            expect(script).toContain('force pushing along the X direction');
            expect(script).toContain('twisting force around the Z direction');
        });

        it('explains the loops, the waiting and every reading of the sensor', () => {
            const script = lines(definitions(true));
            script.forEach((line, position) => {
                if (line.startsWith('while ') || line === 'sync()' || line.includes('force()') || line.includes('get_tcp_force()')) {
                    if (line.startsWith('#')) {
                        return;
                    }
                    expect(script[position - 1]).toMatch(/^# /);
                }
            });
            const text = definitions(true);
            expect(text).toContain('sync() pauses this script until the next controller cycle starts');
            expect(text).toContain('get_steptime() is the length of one cycle');
            expect(text).toContain('STEP 5');
        });

        it('explains a group of lines in a plain sentence, on one line, with no markup', () => {
            for (const mode of modes) {
                for (const script of [preamble(mode, true), body(mode, true), definitions(true)]) {
                    for (const comment of lines(script).filter((line) => line.startsWith('#'))) {
                        expect(comment.startsWith('# ')).toBeTrue();
                        expect(comment.length).toBeGreaterThan(10);
                        expect(comment).not.toContain('\n');
                    }
                }
            }
        });

        it('keeps a comment on one line when the averaging time is an expression with a line break', () => {
            const script = generateFtAverageScript(node('scalar', { duration: expressionInput('a\n+ b') }), undefined, {}, true).getScript();
            expect(script).toContain('for a + b seconds');
            // No line of the explanation is left without its marker.
            expect(lines(script).filter((line) => line.startsWith('#')).every((line) => line.startsWith('# '))).toBeTrue();
        });

        it('explains the corrections of an out-of-range number', () => {
            const script = definitions(true);
            expect(script).toContain('is below the lowest allowed value');
            expect(script).toContain('is above the highest allowed value');
        });
    });

    describe('the generated script, run on a simulated controller', () => {
        /** The script of a program with one node: the preamble, the shared functions and the node. */
        function program(mode: FtAverageMode, duration: number, frequency: number): string {
            const average = node(mode, { duration: valueInput(duration), frequency: valueInput(frequency) });
            return [
                generateFtAverageFunctions().getScript(),
                generateFtAveragePreamble(average).getScript(),
                generateFtAverageScript(average).getScript(),
            ].join('\n');
        }

        it('stores the average of the force readings of the scalar mode', () => {
            // 2 s at 4 Hz is 8 readings: 1 .. 8.
            const result = run(program('scalar', 2, 4), { force: counting() });
            expect(result.read('avg')).toBeCloseTo(4.5, 9);
        });

        it('waits the right number of controller cycles between the readings', () => {
            // 4 Hz at a 2 ms cycle is 125 cycles between readings, and none after the last one.
            expect(run(program('scalar', 2, 4), { force: counting() }).syncs()).toBe(7 * 125);
        });

        it('stores the average of every axis for the pose mode', () => {
            let reading = 0;
            const result = run(program('pose', 1, 3), {
                tcpForce: () => {
                    reading++;
                    return [reading, 2 * reading, 3 * reading, 4 * reading, 5 * reading, 6 * reading];
                },
            });
            // 3 readings: 1, 2, 3.
            expect(result.read('avg')).toEqual([2, 4, 6, 8, 10, 12]);
        });

        it('takes at least one reading, however short the time is', () => {
            const result = run(program('scalar', 0.0001, 1), { force: counting() });
            expect(result.read('avg')).toBe(1);
            expect(result.syncs()).toBe(0);
        });

        it('keeps a frequency above the limit from making the readings faster than every cycle', () => {
            // 500 Hz is the limit, so one reading per 2 ms cycle, and 1 s is 500 readings.
            const result = run(program('scalar', 1, 500), { force: counting() });
            expect(result.syncs()).toBe(499);
        });

        it('gives the right average when two nodes use the same function one after the other', () => {
            const first = node('scalar', { duration: valueInput(1), frequency: valueInput(2), variable: declaration('first') });
            const second = node('scalar', { duration: valueInput(1), frequency: valueInput(4), variable: declaration('second') });
            const script = [first, second]
                .flatMap((average) => [generateFtAveragePreamble(average).getScript()])
                .concat(generateFtAverageFunctions().getScript(), generateFtAverageScript(first).getScript(), generateFtAverageScript(second).getScript())
                .join('\n');
            const result = run(script, { force: counting() });
            // The first node reads 1, 2. The second reads 3, 4, 5, 6 and starts again from zero.
            expect(result.read('first')).toBe(1.5);
            expect(result.read('second')).toBe(4.5);
        });
    });

    describe('helperNames', () => {
        it('gives valid identifiers that belong to the averaging functions', () => {
            const helpers = helperNames();
            for (const name of [helpers.count, helpers.duration, helpers.frequency, helpers.sum(null), helpers.sum(3)]) {
                expect(isVariableName(name)).toBeTrue();
                expect(name.startsWith('ftavg_')).toBeTrue();
            }
        });
    });

    describe('normalizeFtAverageNode', () => {
        it('gives a new node its defaults', () => {
            const created = normalizeFtAverageNode(undefined, declaration('force_avg'));
            expect(created.type).toBe(FT_AVERAGE_PROGRAM_NODE_TYPE);
            expect(created.allowsChildren).toBeFalse();
            expect(created.parameters).toEqual({
                mode: 'scalar',
                duration: valueInput(1),
                frequency: valueInput(100),
                variable: declaration('force_avg'),
            });
        });

        it('keeps valid parameters and the stored variable, and repairs the rest', () => {
            const kept = normalizeFtAverageNode(
                { parameters: { mode: 'pose', duration: valueInput(3), frequency: valueInput(20), variable: declaration('mine', 'pose') } },
                declaration('unused'),
            );
            expect(kept.parameters.mode).toBe('pose');
            expect(kept.parameters.duration).toEqual(valueInput(3));
            expect(kept.parameters.frequency).toEqual(valueInput(20));
            expect(kept.parameters.variable).toEqual(declaration('mine', 'pose'));

            const repaired = normalizeFtAverageNode(
                { parameters: { mode: 'bogus' as FtAverageMode, duration: valueInput(-4), frequency: valueInput(9999) } },
                declaration('fallback'),
            );
            expect(repaired.parameters.mode).toBe('scalar');
            expect(repaired.parameters.duration).toEqual(valueInput(1));
            expect(repaired.parameters.frequency).toEqual(valueInput(100));
            expect(repaired.parameters.variable).toEqual(declaration('fallback'));
        });

        it('keeps a variable and an expression', () => {
            const kept = normalizeFtAverageNode(
                { parameters: { duration: variableInput(), frequency: expressionInput('2 * rate') } },
                declaration('unused'),
            );
            expect(kept.parameters.duration).toEqual(variableInput());
            expect(kept.parameters.frequency).toEqual(expressionInput('2 * rate'));
        });

        it('upgrades a node saved by version 1.0.0', () => {
            const upgraded = normalizeFtAverageNode(
                { parameters: { mode: 'pose', durationSeconds: 2.5, frequencyHz: 20, variable: declaration('mine', 'pose') } },
                declaration('unused'),
            );
            expect(upgraded.version).toBe('1.1.0');
            expect(upgraded.parameters.duration).toEqual(valueInput(2.5));
            expect(upgraded.parameters.frequency).toEqual(valueInput(20));
            expect(upgraded.parameters).not.toEqual(jasmine.objectContaining({ durationSeconds: jasmine.anything() }));
        });
    });
});
