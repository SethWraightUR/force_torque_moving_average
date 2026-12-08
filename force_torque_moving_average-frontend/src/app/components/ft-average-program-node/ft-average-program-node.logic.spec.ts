import { VariableDeclaration, VariableReference } from '@universal-robots/contribution-api';
import {
    checkDuration,
    checkFrequency,
    describeNumberInput,
    labelNumberInput,
    formatNumber,
    ftAverageLabel,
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
        it('averages force() for the scalar mode', () => {
            const script = lines(
                generateFtAverageScript(node('scalar', { duration: valueInput(2), frequency: valueInput(50) })).getScript(),
            );
            expect(script).toContain('ftavg_avg_count = 0');
            expect(script).toContain('ftavg_avg_sum = 0.0');
            expect(script).toContain('ftavg_avg_duration = 2.0');
            expect(script).toContain('ftavg_avg_frequency = 50.0');
            expect(script).toContain('ftavg_avg_target = floor(ftavg_avg_duration * ftavg_avg_frequency + 0.5)');
            expect(script).toContain('ftavg_avg_wait = floor((1.0 / ftavg_avg_frequency) / get_steptime() + 0.5)');
            expect(script).toContain('while (ftavg_avg_count < ftavg_avg_target):');
            expect(script).toContain('ftavg_avg_sum = ftavg_avg_sum + force()');
            expect(script).toContain('sync()');
            expect(script[script.length - 1]).toBe('avg = ftavg_avg_sum / ftavg_avg_count');
            expect(script.join('\n')).not.toContain('get_tcp_force');
        });

        it('averages every axis of get_tcp_force() for the pose mode', () => {
            const script = lines(
                generateFtAverageScript(node('pose', { duration: valueInput(0.5), frequency: valueInput(10) })).getScript(),
            );
            expect(script).toContain('while (ftavg_avg_count < ftavg_avg_target):');
            expect(script).toContain('ftavg_avg_sample = get_tcp_force()');
            for (let axis = 0; axis < 6; axis++) {
                expect(script).toContain(`ftavg_avg_sum${axis} = 0.0`);
                expect(script).toContain(`ftavg_avg_sum${axis} = ftavg_avg_sum${axis} + ftavg_avg_sample[${axis}]`);
            }
            expect(script[script.length - 1]).toBe(
                'avg = p[ftavg_avg_sum0 / ftavg_avg_count, ftavg_avg_sum1 / ftavg_avg_count, ' +
                    'ftavg_avg_sum2 / ftavg_avg_count, ftavg_avg_sum3 / ftavg_avg_count, ' +
                    'ftavg_avg_sum4 / ftavg_avg_count, ftavg_avg_sum5 / ftavg_avg_count]',
            );
            expect(script.join('\n')).not.toContain('+ force()');
        });

        it('balances every block', () => {
            for (const mode of ['scalar', 'pose'] as FtAverageMode[]) {
                const script = lines(generateFtAverageScript(node(mode)).getScript());
                const opened = script.filter((line) => /^(if|while)\b/.test(line)).length;
                const closed = script.filter((line) => line === 'end').length;
                expect(closed).toBe(opened);
            }
        });

        it('reads a duration and frequency taken from a variable or an expression when the node runs', () => {
            const script = lines(
                generateFtAverageScript(
                    node('scalar', { duration: variableInput(), frequency: expressionInput('rate * 2') }),
                    undefined,
                    { duration: NUMBER_VARIABLE },
                ).getScript(),
            );
            expect(script).toContain('ftavg_avg_duration = my_time');
            expect(script).toContain('ftavg_avg_frequency = (rate * 2)');
            expect(script.join('\n')).toContain('# Force Torque Moving Average: avg = average of force() over my_time s at rate * 2 Hz');
        });

        it('keeps the duration and frequency inside the limits when the node runs', () => {
            const script = lines(generateFtAverageScript(node('scalar')).getScript());
            const at = (line: string) => script.indexOf(line);
            for (const [variable, min, max] of [
                ['ftavg_avg_duration', '0.0', '3600.0'],
                ['ftavg_avg_frequency', '0.1', '500.0'],
            ]) {
                const low = at(`if (${variable} < ${min}):`);
                const high = at(`if (${variable} > ${max}):`);
                expect(low).toBeGreaterThan(-1);
                expect(script[low + 1]).toBe(`${variable} = ${min}`);
                expect(high).toBeGreaterThan(-1);
                expect(script[high + 1]).toBe(`${variable} = ${max}`);
            }
            // The limits are applied before the number of samples and the wait are worked out.
            expect(at('if (ftavg_avg_frequency > 500.0):')).toBeLessThan(at('ftavg_avg_target = floor(ftavg_avg_duration * ftavg_avg_frequency + 0.5)'));
            expect(script).toContain('if (ftavg_avg_target < 1):');
        });

        it('puts an expression on one line in the comment', () => {
            const script = generateFtAverageScript(node('scalar', { duration: expressionInput('a\n+ b') })).getScript();
            expect(script).toContain('over a + b s');
        });

        it('uses the resolved name of a referenced variable', () => {
            const script = lines(
                generateFtAverageScript(node('scalar', { variable: reference() }), { name: 'my_force', valueType: 'float' }).getScript(),
            );
            expect(script[script.length - 1]).toBe('my_force = ftavg_my_force_sum / ftavg_my_force_count');
        });

        it('emits nothing for an invalid node', () => {
            expect(generateFtAverageScript(node('scalar', { duration: valueInput(-1) })).getScript().trim()).toBe('');
            expect(generateFtAverageScript(node('scalar', { frequency: variableInput() })).getScript().trim()).toBe('');
            expect(generateFtAverageScript(node('pose', { variable: reference() })).getScript().trim()).toBe('');
        });
    });

    describe('generateFtAveragePreamble', () => {
        /** Whether the script declares a helper with this initial value, with or without the `local` or `global` keyword. */
        function declares(script: string[], name: string, value: string): boolean {
            return ['', 'local ', 'global '].some((keyword) => script.includes(`${keyword}${name} = ${value}`));
        }

        it('declares a float result and its helpers for the scalar mode', () => {
            const script = lines(generateFtAveragePreamble(node('scalar')).getScript());
            // The result variable must be global so the program can use it.
            expect(script).toContain('global avg = 0.0');
            expect(declares(script, 'ftavg_avg_sum', '0.0')).toBeTrue();
            expect(declares(script, 'ftavg_avg_count', '0')).toBeTrue();
            expect(declares(script, 'ftavg_avg_target', '0')).toBeTrue();
            expect(declares(script, 'ftavg_avg_duration', '0.0')).toBeTrue();
            expect(declares(script, 'ftavg_avg_frequency', '0.0')).toBeTrue();
        });

        it('declares a pose result and per-axis helpers for the pose mode', () => {
            const script = lines(generateFtAveragePreamble(node('pose')).getScript());
            expect(script).toContain('global avg = p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]');
            expect(declares(script, 'ftavg_avg_sample', 'p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]')).toBeTrue();
            for (let axis = 0; axis < 6; axis++) {
                expect(declares(script, `ftavg_avg_sum${axis}`, '0.0')).toBeTrue();
            }
        });

        it('declares every helper the script assigns', () => {
            for (const mode of ['scalar', 'pose'] as FtAverageMode[]) {
                const preamble = lines(generateFtAveragePreamble(node(mode)).getScript());
                const helpers = lines(generateFtAverageScript(node(mode)).getScript())
                    .map((line) => /^(ftavg_\w+) =/.exec(line)?.[1])
                    .filter((name): name is string => !!name);
                expect(helpers.length).toBeGreaterThan(0);
                for (const helper of helpers) {
                    expect(
                        preamble.some((line) => ['', 'local ', 'global '].some((keyword) => line.startsWith(`${keyword}${helper} =`))),
                    ).toBeTrue();
                }
            }
        });

        it('emits nothing for an invalid node', () => {
            expect(generateFtAveragePreamble(node('scalar', { frequency: valueInput(0) })).getScript().trim()).toBe('');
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

        it('is off unless it is asked for', () => {
            for (const mode of modes) {
                expect(generateFtAveragePreamble(node(mode)).getScript()).toBe(preamble(mode, false));
                expect(generateFtAverageScript(node(mode)).getScript()).toBe(body(mode, false));
            }
        });

        it('adds comments and nothing else, so the program does exactly the same', () => {
            for (const mode of modes) {
                expect(statements(preamble(mode, true))).toEqual(statements(preamble(mode, false)));
                expect(statements(body(mode, true))).toEqual(statements(body(mode, false)));
            }
        });

        it('adds a lot of comments to the script and none to a script of an invalid node', () => {
            for (const mode of modes) {
                const quiet = lines(body(mode, false)).filter((line) => line.startsWith('#')).length;
                const talkative = lines(body(mode, true)).filter((line) => line.startsWith('#')).length;
                expect(talkative).toBeGreaterThan(quiet + 15);
            }
            const invalid = node('scalar', { frequency: valueInput(0) });
            expect(generateFtAverageScript(invalid, undefined, {}, true).getScript().trim()).toBe('');
            expect(generateFtAveragePreamble(invalid, undefined, {}, true).getScript().trim()).toBe('');
        });

        it('explains every variable on the line above the place where it is declared', () => {
            for (const mode of modes) {
                const script = lines(preamble(mode, true));
                const declarations = script.filter((line) => /^(local|global) /.test(line));
                expect(declarations.length).toBeGreaterThan(5);
                script.forEach((line, position) => {
                    if (!/^local /.test(line)) {
                        return;
                    }
                    const name = /^local (\w+) =/.exec(line)?.[1] as string;
                    // The helper is named in the comment, followed by what it means.
                    expect(script[position - 1]).toMatch(new RegExp(`^# ${name}: .{20,}`));
                });
            }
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

        it('names what each of the six axes is in the totals of the pose', () => {
            const script = preamble('pose', true);
            expect(script).toContain('force pushing along the X direction');
            expect(script).toContain('twisting force around the Z direction');
        });

        it('explains the loops, the waiting and every reading of the sensor', () => {
            for (const mode of modes) {
                const script = lines(body(mode, true));
                script.forEach((line, position) => {
                    if (line.startsWith('while ') || line === 'sync()' || line.includes('force()') || line.includes('get_tcp_force()')) {
                        if (line.startsWith('#')) {
                            return;
                        }
                        expect(script[position - 1]).toMatch(/^# /);
                    }
                });
            }
            const script = body('scalar', true);
            expect(script).toContain('sync() pauses this script until the next controller cycle starts');
            expect(script).toContain('get_steptime() is the length of one cycle');
            expect(script).toContain('STEP 6');
        });

        it('explains a group of lines in a plain sentence, on one line, with no markup', () => {
            for (const mode of modes) {
                for (const script of [preamble(mode, true), body(mode, true)]) {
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
            const script = body('scalar', true);
            expect(script).toContain('is below the lowest allowed value');
            expect(script).toContain('is above the highest allowed value');
        });
    });

    describe('helperNames', () => {
        it('is unique per result variable and a valid identifier', () => {
            expect(helperNames('a').count).not.toBe(helperNames('b').count);
            expect(isVariableName(helperNames('a-b c').count)).toBeTrue();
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
