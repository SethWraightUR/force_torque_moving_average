import { ApplicationVariable, VariableDeclaration, VariableReference } from '@universal-robots/contribution-api';
import { valueInput } from '../ft-average-program-node/ft-average-program-node.logic';
import { FtAverageMode, FtNumberInput } from '../ft-average-program-node/ft-average-program-node.node';
import {
    FT_MOVING_AVERAGE_APPLICATION_NODE_TYPE,
    FT_MOVING_AVERAGE_APPLICATION_NODE_VERSION,
    FtMovingAverageApplicationNodeNode,
    FtMovingAverageEntry,
} from './ft-moving-average-application-node.node';
import {
    addEntry,
    blockLayout,
    createEntry,
    emptyNode,
    entryProblem,
    generateApplicationPreamble,
    generateMovingAveragePreamble,
    helperNames,
    isApplicationVariable,
    isNumericType,
    listElements,
    MAX_TOTAL_LIST_ELEMENTS,
    MOVING_AVERAGE_BLOCKS,
    movingAverageProblems,
    namedApplicationVariables,
    normalizeEntry,
    normalizeNode,
    removeEntry,
    ResolvedEntries,
    ResolvedMovingAverageVariable,
    resolveApplicationVariableByName,
    uniqueVariableName,
    updateEntry,
    validateVariableName,
    variableNameForMode,
    ringSize,
    windowSamples,
    withVerbose,
} from './ft-moving-average.logic';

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

/** An entry with a fixed id, so tests can refer to it. */
function entry(id: string, mode: FtAverageMode, overrides: Partial<FtMovingAverageEntry> = {}): FtMovingAverageEntry {
    const name = `${id}_avg`;
    return {
        ...createEntry(declaration(name, mode === 'pose' ? 'pose' : 'float'), mode),
        id,
        ...overrides,
    };
}

function nodeOf(...averages: FtMovingAverageEntry[]): FtMovingAverageApplicationNodeNode {
    return { ...emptyNode(), averages };
}

const NUMBER_VARIABLE: ResolvedMovingAverageVariable = { name: 'my_time', valueType: 'float' };

function lines(script: string): string[] {
    return script.split('\n').map((line) => line.trim());
}

/**
 * Runs a generated script the way the controller would, so the tests can check the averages it produces and
 * not only the text. The script is translated line by line to JavaScript: the thread becomes a generator that
 * is resumed once per controller cycle, and `sync()` is the point where it gives the cycle back. Only the
 * parts of URScript the generator writes are translated.
 */
function toJavaScript(script: string): string {
    // The locals of the thread are declared at the top, so a test can read them. The thread sets them when it starts.
    const locals: string[] = [];
    const translated = lines(script)
        .map((line) => {
            if (line === '') {
                return '';
            }
            if (line.startsWith('#')) {
                return `//${line.slice(1)}`;
            }
            if (line === 'end') {
                return '}';
            }
            if (line === 'else:') {
                return '} else {';
            }
            if (line === 'sync()') {
                return 'yield;';
            }
            const local = /^local (\w+) = (.*)$/.exec(line);
            if (local) {
                locals.push(local[1]);
                line = `${local[1]} = ${local[2]}`;
            }
            return line
                .replace(/^global /, 'var ')
                .replace(/^thread (\w+)\(\):$/, 'function* $1() {')
                .replace(/^(if|while) \((.*)\):$/, '$1 ($2) {')
                .replace(/^(\w+) = run (\w+)\(\)$/, 'var $1 = $2()')
                .replace(/\bp\[/g, '[')
                .replace(/\bTrue\b/g, 'true');
        })
        .join('\n');
    return `${locals.length ? `var ${locals.join(', ')};` : ''}\n${translated}`;
}

interface Simulation {
    /** Value of a script variable. */
    read(name: string): unknown;
    /** Sets a script variable, the way the program does. */
    write(name: string, value: unknown): void;
    /** Runs the thread for a number of controller cycles. */
    cycle(count: number): void;
}

function simulate(
    script: string,
    sensors: { force?: () => number; tcpForce?: () => number[] } = {},
    stepTime = 0.002,
    declared = '',
): Simulation {
    const body = `
        const floor = Math.floor;
        const make_list = (length, value) => new Array(length).fill(value);
        const get_steptime = () => stepTime;
        const force = () => sensors.force();
        const get_tcp_force = () => sensors.tcpForce();
        ${declared}
        ${toJavaScript(script)}
        return {
            read: (name) => eval(name),
            write: (name, value) => eval(name + ' = ' + JSON.stringify(value)),
            thread: ft_moving_average_thread_handle,
        };
    `;
    // eslint-disable-next-line no-new-func
    const context = new Function('sensors', 'stepTime', body)(sensors, stepTime);
    return {
        read: (name) => context.read(name),
        write: (name, value) => context.write(name, value),
        cycle: (count) => {
            for (let i = 0; i < count; i++) {
                context.thread.next();
            }
        },
    };
}

/** A force that reads 1, 2, 3 and so on, one value for every sample taken. */
function countingForce(): () => number {
    let count = 0;
    return () => ++count;
}

describe('ft-moving-average.logic', () => {
    describe('windowSamples, blockLayout and ringSize', () => {
        it('rounds duration times frequency and never goes below one', () => {
            expect(windowSamples(1, 100)).toBe(100);
            expect(windowSamples(0.015, 100)).toBe(2);
            expect(windowSamples(0.001, 1)).toBe(1);
        });

        it('keeps one sample per block while the window has up to 100 samples', () => {
            expect(blockLayout(1)).toEqual({ blockSize: 1, blocks: 1 });
            expect(blockLayout(100)).toEqual({ blockSize: 1, blocks: 100 });
        });

        it('divides a longer window into at most 100 blocks that hold at least its samples', () => {
            expect(blockLayout(101)).toEqual({ blockSize: 2, blocks: 51 });
            expect(blockLayout(1000)).toEqual({ blockSize: 10, blocks: 100 });
            expect(blockLayout(1801000)).toEqual({ blockSize: 18010, blocks: 100 });
            for (const samples of [1, 7, 99, 100, 101, 150, 199, 999, 1001, 12345, 1800000]) {
                const { blockSize, blocks } = blockLayout(samples);
                expect(blocks).toBeLessThanOrEqual(MOVING_AVERAGE_BLOCKS);
                expect(blocks * blockSize).toBeGreaterThanOrEqual(samples);
                expect(blocks * blockSize - samples).toBeLessThan(blockSize);
            }
        });

        it('sizes the ring of blocks exactly when both numbers are typed', () => {
            // 100 samples: 100 blocks of one sample, and one more slot for the block being filled.
            expect(ringSize(entry('e0', 'scalar', { duration: valueInput(2), frequency: valueInput(50) }))).toBe(101);
            expect(ringSize(entry('e0', 'scalar', { duration: valueInput(0.02), frequency: valueInput(100) }))).toBe(3);
            expect(ringSize(entry('e0', 'scalar', { duration: valueInput(3600), frequency: valueInput(500) }))).toBe(101);
        });

        it('makes room for the most blocks when a number is not typed', () => {
            expect(ringSize(entry('e0', 'scalar', { duration: variableInput() }))).toBe(MOVING_AVERAGE_BLOCKS + 1);
            expect(ringSize(entry('e0', 'scalar', { frequency: expressionInput('2 * 50') }))).toBe(MOVING_AVERAGE_BLOCKS + 1);
        });
    });

    describe('variable names', () => {
        it('accepts the names PolyScope X accepts', () => {
            expect(validateVariableName('force_avg', [])).toBeNull();
            expect(validateVariableName('', [])).toBe('empty');
            expect(validateVariableName('1avg', [])).toBe('invalid');
            expect(validateVariableName('_avg', [])).toBe('invalid');
            expect(validateVariableName('a b', [])).toBe('invalid');
        });

        it('rejects a name another variable has, but lets a variable keep its own name', () => {
            expect(validateVariableName('taken', ['taken', 'other'])).toBe('in-use');
            expect(validateVariableName('taken', ['taken'], 'taken')).toBeNull();
        });

        it('makes a name unique by numbering it', () => {
            expect(uniqueVariableName('avg', [])).toBe('avg');
            expect(uniqueVariableName('avg', ['avg'])).toBe('avg_2');
            expect(uniqueVariableName('avg', ['avg', 'avg_2'])).toBe('avg_3');
        });

        it('follows the mode only while the name is a suggested one', () => {
            expect(variableNameForMode('force_moving_avg', 'pose', [])).toBe('force_torque_moving_avg');
            expect(variableNameForMode('force_torque_moving_avg_2', 'scalar', [])).toBe('force_moving_avg');
            expect(variableNameForMode('my_force', 'pose', [])).toBe('my_force');
            expect(variableNameForMode('force_moving_avg', 'pose', ['force_torque_moving_avg'])).toBe('force_torque_moving_avg_2');
        });
    });

    describe('isApplicationVariable', () => {
        it('is true only for a variable no program node declares', () => {
            expect(isApplicationVariable({})).toBeTrue();
            expect(isApplicationVariable({ programNodeMetadata: { programNodeId: 'n', isSuppressed: false } })).toBeFalse();
        });
    });

    describe('application variables made in PolyScope X', () => {
        const made = {
            win_time: { variable: { name: 'win_time', valueType: 'float' }, value: 2 },
            rate: { variable: { name: 'rate', valueType: 'integer' }, value: 50 },
            label: { variable: { name: 'label', valueType: 'string' }, value: 'a' },
        } as unknown as Record<string, ApplicationVariable>;

        it('lists them by name and type', () => {
            expect(namedApplicationVariables(made)).toEqual([
                { name: 'win_time', valueType: 'float' },
                { name: 'rate', valueType: 'integer' },
                { name: 'label', valueType: 'string' },
            ]);
            expect(namedApplicationVariables(undefined)).toEqual([]);
            expect(namedApplicationVariables(null)).toEqual([]);
            expect(namedApplicationVariables({ broken: {} } as unknown as Record<string, ApplicationVariable>)).toEqual([]);
        });

        it('tells which types are numbers', () => {
            expect(isNumericType('float')).toBeTrue();
            expect(isNumericType('integer')).toBeTrue();
            expect(isNumericType('string')).toBeFalse();
            expect(isNumericType(undefined)).toBeFalse();
        });

        it('finds one by its name, as a variable without a reference', () => {
            expect(resolveApplicationVariableByName('win_time', made)).toEqual({
                name: 'win_time',
                valueType: 'float',
                isDeleted: false,
                isSuppressed: false,
                declaredByProgramNode: false,
                byName: true,
            });
            expect(resolveApplicationVariableByName('missing', made)).toBeUndefined();
            expect(resolveApplicationVariableByName(undefined, made)).toBeUndefined();
            expect(resolveApplicationVariableByName('win_time', undefined)).toBeUndefined();
        });

        it('accepts a number taken from one by name, without a reference', () => {
            const byName: FtNumberInput = { selectedType: 'VARIABLE', value: 'win_time' };
            const taken = entry('e0', 'scalar', { duration: byName });
            expect(entryProblem(taken, { duration: resolveApplicationVariableByName('win_time', made) })).toBeUndefined();
            expect(entryProblem(taken)).toContain('not found');
            expect(entryProblem(taken, { duration: resolveApplicationVariableByName('label', made) })).toContain('must be a number');
        });

        it('writes the variable into the script', () => {
            const byName: FtNumberInput = { selectedType: 'VARIABLE', value: 'rate' };
            const script = generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { frequency: byName })), {
                a: { frequency: resolveApplicationVariableByName('rate', made) },
            }).getScript();
            expect(script).toContain(`${helperNames(0).frequency} = rate`);
        });
    });

    describe('entryProblem', () => {
        it('accepts an entry with its default values', () => {
            expect(entryProblem(entry('e0', 'scalar'))).toBeUndefined();
            expect(entryProblem(entry('e1', 'pose'))).toBeUndefined();
        });

        it('rejects numbers outside the limits of the program node', () => {
            expect(entryProblem(entry('e0', 'scalar', { duration: valueInput(0) }))).toContain('Averaging time');
            expect(entryProblem(entry('e0', 'scalar', { duration: valueInput(3601) }))).toContain('Averaging time');
            expect(entryProblem(entry('e0', 'scalar', { frequency: valueInput(0.05) }))).toContain('Frequency');
            expect(entryProblem(entry('e0', 'scalar', { frequency: valueInput(501) }))).toContain('Frequency');
        });

        it('accepts the longest window, which is kept in blocks and takes no more memory than a short one', () => {
            const longest = entry('e0', 'pose', { duration: valueInput(3600), frequency: valueInput(500) });
            expect(entryProblem(longest)).toBeUndefined();
            expect(listElements(longest)).toBe((MOVING_AVERAGE_BLOCKS + 1) * 6);
        });

        it('checks a variable the number is taken from', () => {
            const taken = entry('e0', 'scalar', { duration: variableInput() });
            expect(entryProblem(taken, { duration: NUMBER_VARIABLE })).toBeUndefined();
            expect(entryProblem(taken)).toContain('not found');
            expect(entryProblem(taken, { duration: { ...NUMBER_VARIABLE, valueType: 'pose' } })).toContain('must be a number');
            expect(entryProblem(taken, { duration: { ...NUMBER_VARIABLE, isDeleted: true } })).toContain('deleted');
        });

        it('accepts only application variables for a number', () => {
            const taken = entry('e0', 'scalar', { frequency: variableInput('rate', 'ref-rate') });
            const program: ResolvedMovingAverageVariable = { name: 'rate', valueType: 'float', declaredByProgramNode: true };
            expect(entryProblem(taken, { frequency: program })).toBe('Frequency variable must be an application variable');
            expect(entryProblem(taken, { frequency: { ...program, declaredByProgramNode: false } })).toBeUndefined();
        });

        it('needs an expression to have text', () => {
            expect(entryProblem(entry('e0', 'scalar', { duration: expressionInput('  ') }))).toContain('expression');
            expect(entryProblem(entry('e0', 'scalar', { duration: expressionInput('2 * 3') }))).toBeUndefined();
        });

        it('checks the result variable against the mode', () => {
            expect(entryProblem(entry('e0', 'scalar', { variable: declaration('x', 'pose') }))).toContain('float');
            expect(entryProblem(entry('e0', 'pose', { variable: declaration('x', 'float') }))).toContain('pose');
        });

        it('accepts a referenced application variable of the right type only', () => {
            const referenced = entry('e0', 'scalar', { variable: reference('ref-out') });
            const found: ResolvedMovingAverageVariable = { name: 'shared_out', valueType: 'float' };
            expect(entryProblem(referenced, { variable: found })).toBeUndefined();
            expect(entryProblem(referenced)).toBe('Variable not found');
            expect(entryProblem(referenced, { variable: { ...found, declaredByProgramNode: true } })).toBe(
                'Variable must be an application variable',
            );
            expect(entryProblem(referenced, { variable: { ...found, valueType: 'pose' } })).toContain('float');
        });
    });

    describe('movingAverageProblems', () => {
        it('reports nothing for valid entries with different variables', () => {
            expect(movingAverageProblems(nodeOf(entry('a', 'scalar'), entry('b', 'pose')))).toEqual({});
        });

        it('reports each invalid entry by id', () => {
            const problems = movingAverageProblems(nodeOf(entry('a', 'scalar'), entry('b', 'scalar', { duration: valueInput(0) })));
            expect(Object.keys(problems)).toEqual(['b']);
        });

        it('reports an entry that writes to the variable of an earlier entry', () => {
            const shared = declaration('shared');
            const problems = movingAverageProblems(nodeOf(entry('a', 'scalar', { variable: shared }), entry('b', 'scalar', { variable: shared })));
            expect(problems).toEqual({ b: 'Variable is already used by another average' });
        });

        it('keeps every list the thread creates below the controller limits', () => {
            // A list has 101 elements at most, far below the 40960 bytes the controller refuses (about 10 bytes per element).
            const largestPose = entry('a', 'pose', { duration: variableInput(), frequency: valueInput(10) });
            expect(listElements(largestPose)).toBe((MOVING_AVERAGE_BLOCKS + 1) * 6);
            expect((MOVING_AVERAGE_BLOCKS + 1) * 10).toBeLessThan(40960);
            expect(listElements(largestPose)).toBeLessThanOrEqual(MAX_TOTAL_LIST_ELEMENTS);
        });

        /** Pose averages, each with its own variable, that all reserve the largest window. */
        function poseEntries(count: number): FtMovingAverageEntry[] {
            return Array.from({ length: count }, (_, i) => entry(`e${i}`, 'pose', { duration: expressionInput('1') }));
        }

        it('reports an entry that would take more list memory than is left', () => {
            const fits = Math.floor(MAX_TOTAL_LIST_ELEMENTS / ((MOVING_AVERAGE_BLOCKS + 1) * 6));
            expect(movingAverageProblems(nodeOf(...poseEntries(fits)))).toEqual({});
            const problems = movingAverageProblems(nodeOf(...poseEntries(fits + 1)));
            expect(Object.keys(problems)).toEqual([`e${fits}`]);
            expect(problems[`e${fits}`]).toContain('memory');
        });

        it('lets an entry that cannot run leave its memory to the next one', () => {
            const fits = Math.floor(MAX_TOTAL_LIST_ELEMENTS / ((MOVING_AVERAGE_BLOCKS + 1) * 6));
            const entries = poseEntries(fits + 1);
            entries[0] = { ...entries[0], frequency: valueInput(0) };
            expect(Object.keys(movingAverageProblems(nodeOf(...entries)))).toEqual(['e0']);
        });

        it('finds a shared variable when one entry declares it and another refers to it', () => {
            const resolved: ResolvedEntries = { b: { variable: { name: 'a_avg', valueType: 'float' } } };
            const problems = movingAverageProblems(nodeOf(entry('a', 'scalar'), entry('b', 'scalar', { variable: reference('ref-a') })), resolved);
            expect(problems).toEqual({ b: 'Variable is already used by another average' });
        });
    });

    describe('editing the node', () => {
        it('creates entries with the defaults of the program node', () => {
            const created = createEntry(declaration('avg'));
            expect(created.mode).toBe('scalar');
            expect(created.duration).toEqual(valueInput(1));
            expect(created.frequency).toEqual(valueInput(100));
            expect(created.id).toBeTruthy();
            expect(createEntry(declaration('other')).id).not.toBe(created.id);
        });

        it('adds, updates and removes entries without changing the original node', () => {
            const original = emptyNode();
            const first = entry('a', 'scalar');
            const added = addEntry(addEntry(original, first), entry('b', 'pose'));
            expect(original.averages).toEqual([]);
            expect(added.averages.map((item) => item.id)).toEqual(['a', 'b']);

            const updated = updateEntry(added, 'a', { duration: valueInput(5) });
            expect(updated.averages[0].duration).toEqual(valueInput(5));
            expect(added.averages[0].duration).toEqual(valueInput(1));

            expect(removeEntry(updated, 'a').averages.map((item) => item.id)).toEqual(['b']);
        });

        it('returns the same node when the entry to update does not exist', () => {
            const current = nodeOf(entry('a', 'scalar'));
            expect(updateEntry(current, 'missing', { duration: valueInput(5) })).toBe(current);
        });
    });

    describe('normalizeNode', () => {
        it('gives an empty node for nothing', () => {
            const node = normalizeNode(undefined);
            expect(node.type).toBe(FT_MOVING_AVERAGE_APPLICATION_NODE_TYPE);
            expect(node.version).toBe(FT_MOVING_AVERAGE_APPLICATION_NODE_VERSION);
            expect(node.averages).toEqual([]);
        });

        it('keeps a complete entry as it is', () => {
            const complete = entry('a', 'pose', { duration: variableInput(), frequency: expressionInput('50') });
            expect(normalizeNode(nodeOf(complete)).averages).toEqual([complete]);
        });

        it('repairs missing or invalid parameters', () => {
            const repaired = normalizeEntry({ variable: declaration('x'), mode: 'sideways' as FtAverageMode, duration: valueInput(-1) });
            expect(repaired?.mode).toBe('scalar');
            expect(repaired?.duration).toEqual(valueInput(1));
            expect(repaired?.frequency).toEqual(valueInput(100));
            expect(repaired?.id).toBeTruthy();
        });

        it('drops an entry that has no variable', () => {
            const broken = { id: 'x', mode: 'scalar' } as unknown as FtMovingAverageEntry;
            expect(normalizeNode(nodeOf(broken, entry('a', 'scalar'))).averages.map((item) => item.id)).toEqual(['a']);
        });
    });

    describe('generateMovingAveragePreamble', () => {
        it('generates nothing for a node without moving averages', () => {
            expect(generateMovingAveragePreamble(emptyNode()).getScript().trim()).toBe('');
        });

        it('declares the result variables and starts one thread for all of them', () => {
            const script = lines(generateMovingAveragePreamble(nodeOf(entry('a', 'scalar'), entry('b', 'pose'))).getScript());
            expect(script).toContain('global a_avg = 0.0');
            expect(script).toContain('global b_avg = p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]');
            expect(script.filter((line) => line.startsWith('thread '))).toEqual(['thread ft_moving_average_thread():']);
            expect(script.filter((line) => line.includes('= run '))).toEqual(['ft_moving_average_thread_handle = run ft_moving_average_thread()']);
            expect(script).toContain('while (True):');
            expect(script).toContain('sync()');
        });

        it('keeps the helpers of every entry apart and local to the thread', () => {
            const script = lines(generateMovingAveragePreamble(nodeOf(entry('a', 'scalar'), entry('b', 'scalar'))).getScript());
            expect(script).toContain(`local ${helperNames(0).sum(null)} = 0.0`);
            expect(script).toContain(`local ${helperNames(1).sum(null)} = 0.0`);
            expect(script.filter((line) => line.startsWith('global '))).toEqual(['global a_avg = 0.0', 'global b_avg = 0.0']);
        });

        it('uses one list of block sums for the scalar force and one per axis for the pose', () => {
            // 10 samples are 10 blocks of one sample, and one more slot is for the block being filled.
            const scalar = lines(generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(1), frequency: valueInput(10) }))).getScript());
            expect(scalar.filter((line) => line.includes('make_list('))).toEqual([`local ${helperNames(0).buffer(null)} = make_list(11, 0.0)`]);
            const pose = lines(generateMovingAveragePreamble(nodeOf(entry('a', 'pose', { duration: valueInput(1), frequency: valueInput(10) }))).getScript());
            expect(pose.filter((line) => line.includes('make_list(')).length).toBe(6);
            for (let axis = 0; axis < 6; axis++) {
                expect(pose).toContain(`local ${helperNames(0).buffer(axis)} = make_list(11, 0.0)`);
            }
        });

        it('does not declare a variable that another application node declares', () => {
            const referenced = entry('a', 'scalar', { variable: reference('ref-out') });
            const script = lines(
                generateMovingAveragePreamble(nodeOf(referenced), { a: { variable: { name: 'shared_out', valueType: 'float' } } }).getScript(),
            );
            expect(script.filter((line) => line.startsWith('global '))).toEqual([]);
            expect(script).toContain('shared_out = ' + `${helperNames(0).sum(null)} / ${helperNames(0).filled}`);
        });

        it('writes a typed number, a variable and an expression into the script', () => {
            const script = generateMovingAveragePreamble(
                nodeOf(entry('a', 'scalar', { duration: variableInput('my_time', 'ref-time'), frequency: expressionInput('2 *\n 50') })),
                { a: { duration: NUMBER_VARIABLE } },
            ).getScript();
            expect(script).toContain(`${helperNames(0).duration} = my_time`);
            expect(script).toContain(`${helperNames(0).frequency} = (2 * 50)`);
        });

        it('limits the numbers it reads to the limits of the number fields', () => {
            const script = lines(generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: variableInput() })), { a: { duration: NUMBER_VARIABLE } }).getScript());
            expect(script).toContain(`if (${helperNames(0).duration} > 3600.0):`);
            expect(script).toContain(`if (${helperNames(0).frequency} < 0.1):`);
            expect(script).toContain(`if (${helperNames(0).frequency} > 500.0):`);
            // The list holds the blocks of the largest window and one more, and the script never goes past it.
            expect(script).toContain(`if (${helperNames(0).ring} > ${MOVING_AVERAGE_BLOCKS + 1}.0):`);
        });

        it('skips an invalid entry, says so in a comment and still runs the others', () => {
            const script = lines(
                generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(0) }), entry('b', 'scalar'))).getScript(),
            );
            expect(script.some((line) => line.startsWith('#') && line.includes('"a_avg" is skipped'))).toBeTrue();
            expect(script).not.toContain('global a_avg = 0.0');
            expect(script).toContain('global b_avg = 0.0');
            expect(script).toContain(`local ${helperNames(0).sum(null)} = 0.0`);
            expect(script).not.toContain(`local ${helperNames(1).sum(null)} = 0.0`);
        });

        it('generates no thread when every entry is invalid', () => {
            const script = generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(0) }))).getScript();
            expect(script).not.toContain('thread ');
            expect(script).not.toContain('global ');
        });

        it('keeps a comment on one line when an expression holds a line break', () => {
            const script = generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: expressionInput('1\n+ 1') }))).getScript();
            expect(script).toContain('over 1 + 1 s');
            expect(lines(script).every((line) => line === '' || !line.startsWith('+'))).toBeTrue();
        });
    });

    describe('generateApplicationPreamble', () => {
        it('defines the shared averaging functions even when there are no moving averages', () => {
            const script = lines(generateApplicationPreamble(emptyNode()).getScript());
            expect(script.filter((line) => line.startsWith('def '))).toEqual([
                'def ft_average_scalar(ftavg_duration,ftavg_frequency):',
                'def ft_average_pose(ftavg_duration,ftavg_frequency):',
            ]);
            expect(script.some((line) => line.startsWith('thread '))).toBeFalse();
        });

        it('defines the functions before the moving averages and keeps the moving averages as they are', () => {
            const node = nodeOf(entry('a', 'scalar'));
            const preamble = generateApplicationPreamble(node).getScript();
            const movingAverages = generateMovingAveragePreamble(node).getScript();
            expect(preamble.endsWith(movingAverages)).toBeTrue();
            expect(preamble.indexOf('def ft_average_pose(')).toBeLessThan(preamble.indexOf('global a_avg'));
        });

        it('explains the functions only in verbose mode', () => {
            const quiet = generateApplicationPreamble(nodeOf()).getScript();
            const talkative = generateApplicationPreamble(withVerbose(nodeOf(), true)).getScript();
            expect(quiet).not.toContain('shared functions');
            expect(talkative).toContain('shared functions');
        });
    });

    describe('verbose mode', () => {
        const verboseNode = (...averages: FtMovingAverageEntry[]) => withVerbose(nodeOf(...averages), true);
        const scalarAndPose = () => [entry('a', 'scalar'), entry('b', 'pose')];

        /** Every statement of a script, which is every line that is not a comment. */
        function statements(script: string): string[] {
            return lines(script).filter((line) => line !== '' && !line.startsWith('#'));
        }

        function comments(script: string): string[] {
            return lines(script).filter((line) => line.startsWith('#'));
        }

        it('is off by default, for a new node and for a node saved before it existed', () => {
            expect(emptyNode().verbose).toBeFalse();
            expect(normalizeNode(undefined).verbose).toBeFalse();
            expect(normalizeNode({ averages: [] }).verbose).toBeFalse();
            expect(normalizeNode({ averages: [], verbose: 'yes' as unknown as boolean }).verbose).toBeFalse();
        });

        it('is kept when a node is loaded', () => {
            expect(normalizeNode(verboseNode(entry('a', 'scalar'))).verbose).toBeTrue();
        });

        it('switches on and off without changing the original node', () => {
            const quiet = nodeOf(entry('a', 'scalar'));
            const loud = withVerbose(quiet, true);
            expect(quiet.verbose).toBeFalse();
            expect(loud.verbose).toBeTrue();
            expect(loud.averages).toBe(quiet.averages);
            expect(withVerbose(loud, false).verbose).toBeFalse();
        });

        it('adds no comments about the code when it is off', () => {
            const script = generateMovingAveragePreamble(nodeOf(...scalarAndPose())).getScript();
            expect(comments(script).length).toBeLessThan(8);
            expect(script).not.toContain('PART 1');
        });

        it('adds comments and nothing else, so the program does exactly the same', () => {
            const quiet = generateMovingAveragePreamble(nodeOf(...scalarAndPose())).getScript();
            const loud = generateMovingAveragePreamble(verboseNode(...scalarAndPose())).getScript();
            expect(statements(loud)).toEqual(statements(quiet));
            expect(comments(loud).length).toBeGreaterThan(comments(quiet).length + 50);
        });

        it('explains every variable on the line above the place where it is declared', () => {
            const script = lines(generateMovingAveragePreamble(verboseNode(...scalarAndPose())).getScript());
            let locals = 0;
            script.forEach((line, position) => {
                const name = /^local (\w+) =/.exec(line)?.[1];
                if (name) {
                    locals++;
                    expect(script[position - 1]).toMatch(new RegExp(`^# ${name}: .{20,}`));
                }
            });
            // 13 helpers and one sum and one buffer for a scalar, plus 13 helpers, six sums and six buffers for a pose.
            expect(locals).toBe(15 + 25);
        });

        it('explains the result variable where it is declared, and says when it is declared somewhere else', () => {
            const resolved: ResolvedEntries = { c: { variable: { name: 'shared_out', valueType: 'float' } } };
            const script = lines(
                generateMovingAveragePreamble(verboseNode(...scalarAndPose(), entry('c', 'scalar', { variable: reference('ref-out') })), resolved).getScript(),
            );
            expect(script[script.indexOf('global a_avg = 0.0') - 1]).toContain('a_avg is a RESULT');
            expect(script[script.indexOf('global a_avg = 0.0') - 1]).toContain('newtons');
            expect(script[script.indexOf('global b_avg = p[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]') - 1]).toContain('six numbers');
            expect(script.some((line) => line.startsWith('#') && line.includes('shared_out is a result variable that is declared somewhere else'))).toBeTrue();
        });

        it('explains the thread, the endless loop, the wait and the start of the thread', () => {
            const script = generateMovingAveragePreamble(verboseNode(entry('a', 'scalar'))).getScript();
            const all = lines(script);
            for (const needle of ['thread ft_moving_average_thread():', 'while (True):', 'sync()', 'ft_moving_average_thread_handle = run ft_moving_average_thread()']) {
                expect(all[all.indexOf(needle) - 1]).toMatch(/^# .{20,}/);
            }
            expect(script).toContain('a moving average is the average of the force readings of the last few seconds');
        });

        it('explains every sensor reading and every test of the thread', () => {
            for (const mode of ['scalar', 'pose'] as FtAverageMode[]) {
                const script = lines(generateMovingAveragePreamble(verboseNode(entry('a', mode))).getScript());
                script.forEach((line, position) => {
                    if (line.startsWith('#')) {
                        return;
                    }
                    if (line.includes('force()') || line.includes('get_tcp_force()')) {
                        expect(script[position - 1]).toMatch(/^# /);
                    }
                    // A test that is not part of a correction has a comment above it or above its group.
                    if (line.startsWith('if ') || line.startsWith('while ')) {
                        expect(script.slice(Math.max(0, position - 6), position).some((above) => above.startsWith('# '))).toBeTrue();
                    }
                });
            }
        });

        it('covers each part of the update and the corrections of out-of-range numbers', () => {
            const script = generateMovingAveragePreamble(verboseNode(entry('a', 'pose'))).getScript();
            for (const part of ['PART 1', 'PART 2', 'PART 3', 'PART 4']) {
                expect(script).toContain(part);
            }
            expect(script).toContain('is below the lowest allowed value');
            expect(script).toContain('is above the highest allowed value');
            expect(script).toContain('force pushing along the X direction');
            expect(script).toContain('twisting force around the Z direction');
        });

        it('keeps every comment on one line, also when an expression has a line break', () => {
            const script = generateMovingAveragePreamble(verboseNode(entry('a', 'scalar', { duration: expressionInput('1\n+ 1') }))).getScript();
            for (const comment of comments(script)) {
                expect(comment.startsWith('# ')).toBeTrue();
            }
            expect(script).toContain('over 1 + 1 s');
        });

        it('says nothing for an entry that is skipped, as before', () => {
            const script = generateMovingAveragePreamble(verboseNode(entry('a', 'scalar', { duration: valueInput(0) }))).getScript();
            expect(script).toContain('"a_avg" is skipped');
            expect(script).not.toContain('thread ');
        });

        it('averages exactly as without comments, on a simulated controller', () => {
            const make = (verbose: boolean) =>
                simulate(
                    generateMovingAveragePreamble(
                        withVerbose(nodeOf(entry('a', 'scalar', { duration: valueInput(2), frequency: valueInput(500) })), verbose),
                    ).getScript(),
                    { force: countingForce() },
                );
            const quiet = make(false);
            const loud = make(true);
            for (const cycles of [1, 9, 990, 1500]) {
                quiet.cycle(cycles);
                loud.cycle(cycles);
                expect(loud.read('a_avg')).toBe(quiet.read('a_avg'));
            }
        });

        it('averages every axis of a pose exactly as without comments, on a simulated controller', () => {
            const make = (verbose: boolean) => {
                let count = 0;
                return simulate(
                    generateMovingAveragePreamble(
                        withVerbose(nodeOf(entry('p', 'pose', { duration: valueInput(0.006), frequency: valueInput(500) })), verbose),
                    ).getScript(),
                    {
                        tcpForce: () => {
                            count++;
                            return [count, count * 10, count * 100, -count, -count * 10, 0];
                        },
                    },
                );
            };
            const quiet = make(false);
            const loud = make(true);
            quiet.cycle(7);
            loud.cycle(7);
            expect(loud.read('p_avg')).toEqual(quiet.read('p_avg'));
        });
    });

    describe('the generated script, run on a simulated controller', () => {
        /** One scalar moving average over 5 samples: 0.01 s at 500 Hz, one sample per 2 ms controller cycle. */
        function fiveSampleScript(overrides: Partial<FtMovingAverageEntry> = {}): string {
            return generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(0.01), frequency: valueInput(500), ...overrides }))).getScript();
        }

        it('starts with the initial value of the variable', () => {
            expect(simulate(fiveSampleScript(), { force: countingForce() }).read('a_avg')).toBe(0);
        });

        it('averages the samples taken so far while the window is filling', () => {
            const sim = simulate(fiveSampleScript(), { force: countingForce() });
            sim.cycle(1);
            expect(sim.read('a_avg')).toBe(1);
            sim.cycle(2);
            expect(sim.read('a_avg')).toBe(2); // (1 + 2 + 3) / 3
        });

        it('averages the last samples once the window is full', () => {
            const sim = simulate(fiveSampleScript(), { force: countingForce() });
            sim.cycle(5);
            expect(sim.read('a_avg')).toBe(3); // (1 + 2 + 3 + 4 + 5) / 5
            sim.cycle(1);
            expect(sim.read('a_avg')).toBe(4); // (2 + 3 + 4 + 5 + 6) / 5
            sim.cycle(10);
            expect(sim.read('a_avg')).toBe(14); // (12 + 13 + 14 + 15 + 16) / 5
        });

        it('keeps following the sensor for as long as the thread runs', () => {
            const sim = simulate(fiveSampleScript(), { force: countingForce() });
            sim.cycle(1000);
            // After 1000 samples the window holds 996 .. 1000.
            expect(sim.read('a_avg') as number).toBeCloseTo(998, 6);
        });

        it('tracks a change of the force', () => {
            let value = 10;
            const sim = simulate(fiveSampleScript(), { force: () => value });
            sim.cycle(10);
            expect(sim.read('a_avg')).toBeCloseTo(10, 9);
            value = 20;
            sim.cycle(5);
            expect(sim.read('a_avg')).toBeCloseTo(20, 9);
        });

        it('takes one sample per period of the sample rate', () => {
            let samples = 0;
            // 250 Hz at a 2 ms cycle is one sample every second cycle.
            const sim = simulate(fiveSampleScript({ frequency: valueInput(250), duration: valueInput(0.02) }), {
                force: () => ++samples,
            });
            sim.cycle(1);
            expect(samples).toBe(1);
            sim.cycle(1);
            expect(samples).toBe(1);
            sim.cycle(1);
            expect(samples).toBe(2);
            sim.cycle(7); // 10 cycles in all: samples on cycles 1, 3, 5, 7 and 9
            expect(samples).toBe(5);
        });

        it('never samples more often than once per controller cycle', () => {
            let samples = 0;
            const sim = simulate(fiveSampleScript(), { force: () => ++samples }, 0.008); // a 125 Hz controller, 500 Hz requested
            sim.cycle(4);
            expect(samples).toBe(4);
        });

        it('averages every axis of the pose on its own', () => {
            let count = 0;
            const script = generateMovingAveragePreamble(
                nodeOf(entry('p', 'pose', { duration: valueInput(0.006), frequency: valueInput(500) })),
            ).getScript();
            const sim = simulate(script, {
                tcpForce: () => {
                    count++;
                    return [count, count * 10, count * 100, -count, -count * 10, 0];
                },
            });
            sim.cycle(3);
            expect(sim.read('p_avg')).toEqual([2, 20, 200, -2, -20, 0]);
            sim.cycle(1);
            expect(sim.read('p_avg')).toEqual([3, 30, 300, -3, -30, 0]); // window of 3 holds samples 2, 3 and 4
        });

        it('keeps several moving averages with their own windows and rates', () => {
            let scalarSamples = 0;
            let poseSamples = 0;
            const script = generateMovingAveragePreamble(
                nodeOf(
                    entry('a', 'scalar', { duration: valueInput(0.004), frequency: valueInput(500) }),
                    entry('b', 'pose', { duration: valueInput(0.008), frequency: valueInput(250) }),
                ),
            ).getScript();
            const sim = simulate(script, {
                force: () => ++scalarSamples,
                tcpForce: () => {
                    poseSamples++;
                    return [poseSamples, 0, 0, 0, 0, 0];
                },
            });
            sim.cycle(6);
            // a: window of 2 at one sample per cycle. Samples 1 .. 6, so the window holds 5 and 6.
            expect(sim.read('a_avg')).toBe(5.5);
            // b: window of 2 at one sample every second cycle. Samples on cycles 1, 3 and 5, so 2 and 3 are held.
            expect(sim.read('b_avg')).toEqual([2.5, 0, 0, 0, 0, 0]);
        });

        it('starts a new window when the averaging time changes', () => {
            const script = generateMovingAveragePreamble(
                nodeOf(entry('a', 'scalar', { duration: variableInput('win_time', 'ref-win'), frequency: valueInput(500) })),
                { a: { duration: { name: 'win_time', valueType: 'float' } } },
            ).getScript();
            let value = 100;
            const sim = simulate(script, { force: () => value }, 0.002, 'var win_time = 0.01;');
            sim.cycle(10);
            expect(sim.read('a_avg')).toBeCloseTo(100, 9);
            // A shorter window starts again, so the old samples no longer count.
            value = 0;
            sim.write('win_time', 0.004);
            sim.cycle(1);
            expect(sim.read('a_avg')).toBeCloseTo(0, 9);
            expect(sim.read(helperNames(0).size)).toBe(2);
        });

        it('keeps the longest window in 100 blocks, in a list that never grows', () => {
            const script = generateMovingAveragePreamble(
                nodeOf(entry('a', 'scalar', { duration: variableInput('win_time', 'ref-win'), frequency: valueInput(500) })),
                { a: { duration: { name: 'win_time', valueType: 'float' } } },
            ).getScript();
            const sim = simulate(script, { force: () => 1 }, 0.002, 'var win_time = 3600;');
            sim.cycle(2);
            expect(sim.read(helperNames(0).size)).toBe(1800000);
            expect(sim.read(helperNames(0).block)).toBe(18000);
            expect(sim.read(helperNames(0).ring)).toBe(MOVING_AVERAGE_BLOCKS + 1);
            expect((sim.read(helperNames(0).buffer(null)) as number[]).length).toBe(MOVING_AVERAGE_BLOCKS + 1);
            sim.cycle(50000);
            expect(sim.read('a_avg') as number).toBeCloseTo(1, 9);
            expect((sim.read(helperNames(0).buffer(null)) as number[]).length).toBe(MOVING_AVERAGE_BLOCKS + 1);
        });

        describe('a window of more than 100 samples', () => {
            /** The mean of the samples `first` .. `last` of a force that reads 1, 2, 3 and so on. */
            function meanOfCount(first: number, last: number): number {
                return (first + last) / 2;
            }

            it('averages the samples so far while the window is filling, as an exact window does', () => {
                // 1000 samples: 2 s at 500 Hz, in 100 blocks of 10 samples.
                const sim = simulate(
                    generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(2), frequency: valueInput(500) }))).getScript(),
                    { force: countingForce() },
                );
                let taken = 0;
                for (const samples of [1, 9, 10, 11, 250, 999, 1000]) {
                    sim.cycle(samples - taken);
                    taken = samples;
                    expect(sim.read('a_avg') as number).toBeCloseTo(meanOfCount(1, samples), 6);
                    expect(sim.read(helperNames(0).filled)).toBe(samples);
                }
            });

            it('holds the requested samples and less than one block more once it is full', () => {
                const sim = simulate(
                    generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(2), frequency: valueInput(500) }))).getScript(),
                    { force: countingForce() },
                );
                sim.cycle(1000);
                for (let taken = 1001; taken <= 3500; taken++) {
                    sim.cycle(1);
                    const filled = sim.read(helperNames(0).filled) as number;
                    // The window is the last `filled` samples: it always holds at least 1000 and at most 1009.
                    if (taken > 1010) {
                        expect(filled).toBeGreaterThanOrEqual(1000);
                        expect(filled).toBeLessThanOrEqual(1009);
                    }
                    expect(sim.read('a_avg') as number).toBeCloseTo(meanOfCount(taken - filled + 1, taken), 6);
                }
            });

            it('stays within one percent of the exact moving average', () => {
                const sim = simulate(
                    generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(2), frequency: valueInput(500) }))).getScript(),
                    { force: countingForce() },
                );
                for (let taken = 1; taken <= 5000; taken++) {
                    sim.cycle(1);
                    if (taken > 1000) {
                        const exact = meanOfCount(taken - 999, taken);
                        expect(Math.abs((sim.read('a_avg') as number) - exact) / exact).toBeLessThan(0.01);
                    }
                }
            });

            it('removes a block of the window when it is complete, also when the window is not a multiple of 100', () => {
                // 150 samples: blocks of 2, so 75 blocks hold the window exactly.
                const sim = simulate(
                    generateMovingAveragePreamble(nodeOf(entry('a', 'scalar', { duration: valueInput(0.3), frequency: valueInput(500) }))).getScript(),
                    { force: countingForce() },
                );
                sim.cycle(1000);
                const filled = sim.read(helperNames(0).filled) as number;
                expect(filled).toBeGreaterThanOrEqual(150);
                expect(filled).toBeLessThanOrEqual(151);
                expect(sim.read('a_avg') as number).toBeCloseTo(meanOfCount(1000 - filled + 1, 1000), 6);
            });

            it('averages every axis of the pose on its own', () => {
                let count = 0;
                const sim = simulate(
                    generateMovingAveragePreamble(nodeOf(entry('p', 'pose', { duration: valueInput(0.5), frequency: valueInput(500) }))).getScript(),
                    {
                        tcpForce: () => {
                            count++;
                            return [count, count * 10, -count, 5, 0, count % 2];
                        },
                    },
                );
                sim.cycle(2000);
                const filled = sim.read(helperNames(0).filled) as number;
                const mean = meanOfCount(2000 - filled + 1, 2000);
                const [fx, fy, fz, tx, ty] = sim.read('p_avg') as number[];
                expect(fx).toBeCloseTo(mean, 6);
                expect(fy).toBeCloseTo(mean * 10, 5);
                expect(fz).toBeCloseTo(-mean, 6);
                expect(tx).toBeCloseTo(5, 9);
                expect(ty).toBeCloseTo(0, 9);
            });

            it('does not carry samples over when the window changes to another size', () => {
                const script = generateMovingAveragePreamble(
                    nodeOf(entry('a', 'scalar', { duration: variableInput('win_time', 'ref-win'), frequency: valueInput(500) })),
                    { a: { duration: { name: 'win_time', valueType: 'float' } } },
                ).getScript();
                let value = 100;
                const sim = simulate(script, { force: () => value }, 0.002, 'var win_time = 2;');
                sim.cycle(3000);
                expect(sim.read('a_avg') as number).toBeCloseTo(100, 6);
                value = 0;
                sim.write('win_time', 1);
                sim.cycle(1);
                expect(sim.read('a_avg') as number).toBeCloseTo(0, 9);
                sim.cycle(2000);
                expect(sim.read('a_avg') as number).toBeCloseTo(0, 6);
            });
        });

        it('copes with a variable that is zero', () => {
            const script = generateMovingAveragePreamble(
                nodeOf(entry('a', 'scalar', { duration: valueInput(1), frequency: variableInput('rate', 'ref-rate') })),
                { a: { frequency: { name: 'rate', valueType: 'float' } } },
            ).getScript();
            const sim = simulate(script, { force: () => 7 }, 0.002, 'var rate = 0;');
            sim.cycle(3);
            expect(sim.read('a_avg')).toBe(7);
            expect(sim.read(helperNames(0).frequency)).toBe(0.1);
        });
    });
});
