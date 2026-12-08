import { CUSTOM_ELEMENTS_SCHEMA, SimpleChange } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslateLoader, TranslateModule } from '@ngx-translate/core';
import { Observable, of, Subject } from 'rxjs';
import {
    ApplicationPresenterAPI,
    ApplicationVariable,
    isVariableDeclaration,
    isVariableReference,
    VariableDeclaration,
    VariableDescriptionWithReference,
} from '@universal-robots/contribution-api';
import { TabInputInsertableModel } from '@universal-robots/ui-models';
import { valueInput } from '../ft-average-program-node/ft-average-program-node.logic';
import { DEBUG_MODE, FtMovingAverageApplicationNodeComponent, MovingAverageRow } from './ft-moving-average-application-node.component';
import { FtMovingAverageApplicationNodeNode, FtMovingAverageEntry } from './ft-moving-average-application-node.node';
import { createEntry, emptyNode } from './ft-moving-average.logic';

function declaration(name: string, valueType: VariableDeclaration['valueType'] = 'float'): VariableDeclaration {
    return { id: `id-${name}`, name, valueType, _IDENTIFIER: 'VariableDeclaration' };
}

function description(
    name: string,
    valueType: VariableDeclaration['valueType'],
    extra: Partial<VariableDescriptionWithReference> = {},
): VariableDescriptionWithReference {
    return { name, valueType, reference: { id: `id-${name}`, _IDENTIFIER: 'VariableReference' }, ...extra };
}

/** Marks a variable as declared by a program node. */
const FROM_PROGRAM = { programNodeMetadata: { programNodeId: 'node-1', isSuppressed: false } } as Partial<VariableDescriptionWithReference>;

/** An entry with a fixed id, so tests can find its row. */
function entry(id: string, name: string, overrides: Partial<FtMovingAverageEntry> = {}): FtMovingAverageEntry {
    return { ...createEntry(declaration(name)), id, ...overrides };
}

describe('FtMovingAverageApplicationNodeComponent', () => {
    let fixture: ComponentFixture<FtMovingAverageApplicationNodeComponent>;
    let component: FtMovingAverageApplicationNodeComponent;
    let updateNode: jasmine.Spy;
    let createVariable: jasmine.Spy;
    let renameVariable: jasmine.Spy;
    let node: FtMovingAverageApplicationNodeNode;
    const insertables = {
        inputs: [],
        outputs: [],
        builtins: [],
        functions: [],
        variables: [
            { name: 'win_time', valueType: 'float' },
            { name: 'prog_float', valueType: 'float' },
        ],
    } as unknown as TabInputInsertableModel;

    /** Gives the component its node and API the way PolyScope X does. */
    function load(madeInPolyScope?: Record<string, ApplicationVariable>): void {
        component.applicationAPI = {
            ...(madeInPolyScope ? { applicationVariablesService: { applicationVariables: () => of(madeInPolyScope) } } : {}),
            variableService: {
                createVariable,
                renameVariable,
                variables: () =>
                    of([
                        description('shared_float', 'float'),
                        description('other_float', 'float'),
                        description('shared_pose', 'pose'),
                        description('win_time', 'float'),
                        description('rate_int', 'integer'),
                        description('prog_float', 'float', FROM_PROGRAM),
                        description('deleted_float', 'float', { isDeleted: true }),
                    ]),
            },
            applicationNodeService: { updateNode },
            expressionEditorService: { getTabInputInsertableModel: () => Promise.resolve(insertables) },
        } as unknown as ApplicationPresenterAPI;
        component.applicationNode = node;
        component.ngOnChanges({
            applicationAPI: new SimpleChange(undefined, component.applicationAPI, true),
            applicationNode: new SimpleChange(undefined, node, true),
        });
    }

    /** The row of an entry. */
    function row(id: string): MovingAverageRow {
        const found = component.rows.find((item) => item.id === id);
        if (!found) {
            throw new Error(`No row ${id}`);
        }
        return found;
    }

    beforeEach(async () => {
        node = emptyNode();

        await TestBed.configureTestingModule({
            declarations: [FtMovingAverageApplicationNodeComponent],
            imports: [
                TranslateModule.forRoot({
                    loader: {
                        provide: TranslateLoader,
                        useValue: {
                            getTranslation(): Observable<Record<string, string>> {
                                return of({});
                            },
                        },
                    },
                }),
            ],
            schemas: [CUSTOM_ELEMENTS_SCHEMA],
        }).compileComponents();

        fixture = TestBed.createComponent(FtMovingAverageApplicationNodeComponent);
        component = fixture.componentInstance;
        updateNode = jasmine.createSpy('updateNode').and.resolveTo(undefined);
        createVariable = jasmine
            .createSpy('createVariable')
            .and.callFake(async (name: string, type: VariableDeclaration['valueType']) => declaration(name, type));
        renameVariable = jasmine
            .createSpy('renameVariable')
            .and.callFake(async (variable: VariableDeclaration, name: string) => ({ ...variable, name }));
    });

    it('creates the component', () => {
        expect(component).toBeTruthy();
    });

    it('explains momentary averages above the moving averages', () => {
        load();
        fixture.detectChanges();
        const element: HTMLElement = fixture.nativeElement;
        const sections = Array.from(element.querySelectorAll('section'));
        expect(sections[0].getAttribute('data-testid')).toBe('momentary-section');
        const headings = Array.from(element.querySelectorAll('h3')).map((heading) => heading.textContent?.trim());
        expect(headings[0]).toBe('presenter.ft-moving-average.momentary.title');
        expect(headings[1]).toBe('presenter.ft-moving-average.title');
        expect(element.querySelector('[data-testid="momentary-description"]')?.textContent).toContain(
            'presenter.ft-moving-average.momentary.description',
        );
    });

    it('has no rows for a node without moving averages', () => {
        load();
        expect(component.rows).toEqual([]);
        fixture.detectChanges();
        const element: HTMLElement = fixture.nativeElement;
        expect(element.querySelector('[data-testid="no-averages"]')).not.toBeNull();
        expect(element.querySelectorAll('[data-testid="average-row"]').length).toBe(0);
    });

    it('offers both modes', () => {
        load();
        expect(component.modeOptions.map((option) => option.value)).toEqual(['scalar', 'pose']);
    });

    it('shows one row for every moving average with its stored values', () => {
        node = {
            ...emptyNode(),
            averages: [
                entry('a', 'a_avg', { duration: valueInput(2.5), frequency: valueInput(20) }),
                entry('b', 'b_avg', { mode: 'pose', variable: declaration('b_avg', 'pose') }),
            ],
        };
        load();

        expect(component.rows.map((item) => item.id)).toEqual(['a', 'b']);
        expect(row('a').variableSelection).toBe('a_avg');
        expect(row('a').durationValue).toEqual({ selectedType: 'VALUE', value: '2.5' });
        expect(row('a').frequencyValue).toEqual({ selectedType: 'VALUE', value: '20' });
        expect(row('a').ownsVariable).toBeTrue();
        expect(row('b').mode).toBe('pose');
        fixture.detectChanges();
        expect((fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="average-row"]').length).toBe(2);
    });

    it('keeps the same row objects when nothing changed, so the fields are not rebuilt', () => {
        node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
        load();
        const before = row('a');
        const options = before.variableOptions;
        const duration = before.durationValue;
        component.ngOnChanges({ applicationNode: new SimpleChange(node, node, false) });
        expect(row('a')).toBe(before);
        expect(row('a').variableOptions).toBe(options);
        expect(row('a').durationValue).toBe(duration);
    });

    describe('variables that are offered', () => {
        it('lists only application variables of the right type that are not deleted', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            expect(row('a').variableOptions.map((option) => option.value)).toEqual(['shared_float', 'other_float', 'win_time', 'a_avg']);
        });

        it('offers pose variables for the pose mode', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg', { mode: 'pose', variable: declaration('a_avg', 'pose') })] };
            load();
            expect(row('a').variableOptions.map((option) => option.value)).toEqual(['shared_pose', 'a_avg']);
        });

        it('does not offer a variable another moving average writes to', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg'), entry('b', 'shared_float')] };
            load();
            expect(row('a').variableOptions.map((option) => option.value)).not.toContain('shared_float');
            expect(row('b').variableOptions.map((option) => option.value)).toContain('shared_float');
        });

        it('offers only application variables that are numbers to the number fields', () => {
            load();
            expect(component.numberVariables.map((variable) => variable.name)).toEqual(['shared_float', 'other_float', 'win_time', 'rate_int']);
        });

        it('offers only application variables in the expression editor', async () => {
            load();
            // The insertables arrive asynchronously.
            await new Promise((resolve) => setTimeout(resolve));
            expect(component.expressionInsertables?.variables.map((variable) => variable.name)).toEqual(['win_time']);
        });

        it('lets the number fields list integer variables as well as floats', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            fixture.detectChanges();
            const element: HTMLElement = fixture.nativeElement;
            for (const id of ['duration-input', 'frequency-input']) {
                const field = element.querySelector(`[data-testid="${id}"]`) as unknown as { valueType: unknown };
                expect(field.valueType).toEqual(['float', 'integer']);
            }
        });
    });

    describe('application variables made in PolyScope X', () => {
        /** Variables of the Application > Variables screen. PolyScope X does not list them in the variable service. */
        const made = {
            made_time: { variable: { name: 'made_time', valueType: 'float' }, value: 2 },
            made_rate: { variable: { name: 'made_rate', valueType: 'integer' }, value: 50 },
            made_text: { variable: { name: 'made_text', valueType: 'string' }, value: 'x' },
            // Also listed by the variable service, so it must be offered once.
            win_time: { variable: { name: 'win_time', valueType: 'float' }, value: 1 },
        } as unknown as Record<string, ApplicationVariable>;

        beforeEach(() => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
        });

        it('offers them to the number fields next to the other application variables, each once', () => {
            load(made);
            expect(component.numberVariables.map((variable) => variable.name)).toEqual([
                'shared_float',
                'other_float',
                'win_time',
                'rate_int',
                'made_time',
                'made_rate',
            ]);
        });

        it('keeps offering only application variables in the expression editor', async () => {
            load(made);
            await new Promise((resolve) => setTimeout(resolve));
            expect(component.expressionInsertables?.variables.map((variable) => variable.name)).toEqual(['win_time']);
        });

        it('still works when PolyScope X has no application variables service', () => {
            load();
            expect(component.numberVariables.map((variable) => variable.name)).not.toContain('made_time');
            expect(row('a').problem).toBeUndefined();
        });

        it('stores one by its name, and accepts it', async () => {
            load(made);
            await component.setDuration(row('a'), { selectedType: 'VARIABLE', value: 'made_time' });
            await component.setFrequency(row('a'), { selectedType: 'VARIABLE', value: 'made_rate' });

            const updated = component.applicationNode.averages[0];
            expect(updated.duration).toEqual({ selectedType: 'VARIABLE', value: 'made_time', reference: undefined });
            expect(updated.frequency.value).toBe('made_rate');
            expect(row('a').durationValue).toEqual({ selectedType: 'VARIABLE', value: 'made_time' });
            expect(row('a').durationValid).toBeTrue();
            expect(row('a').frequencyValid).toBeTrue();
            expect(row('a').problem).toBeUndefined();
            expect(updateNode).toHaveBeenCalledTimes(2);
        });

        it('keeps a variable that is not a number or does not exist marked as wrong', async () => {
            load(made);
            for (const name of ['made_text', 'not_there']) {
                await component.setDuration(row('a'), { selectedType: 'VARIABLE', value: name });
                expect(row('a').durationValid).toBeFalse();
                expect(row('a').problem).toBeTruthy();
            }
        });

        it('does not report a variable as missing before the application variables have arrived', () => {
            const arrived = new Subject<Record<string, ApplicationVariable>>();
            node = {
                ...emptyNode(),
                averages: [entry('a', 'a_avg', { duration: { selectedType: 'VARIABLE', value: 'made_time' } })],
            };
            component.applicationAPI = {
                variableService: { createVariable, renameVariable, variables: () => of([]) },
                applicationVariablesService: { applicationVariables: () => arrived },
                applicationNodeService: { updateNode },
            } as unknown as ApplicationPresenterAPI;
            component.applicationNode = node;
            component.ngOnChanges({
                applicationAPI: new SimpleChange(undefined, component.applicationAPI, true),
                applicationNode: new SimpleChange(undefined, node, true),
            });
            expect(row('a').problem).toBeUndefined();
            expect(row('a').durationValid).toBeTrue();

            arrived.next(made);
            expect(row('a').problem).toBeUndefined();
            expect(row('a').durationValid).toBeTrue();
        });
    });

    describe('adding and removing', () => {
        it('adds a moving average with a new variable and the defaults of the program node', async () => {
            load();
            await component.addAverage();

            expect(createVariable).toHaveBeenCalledWith('force_moving_avg', 'float');
            expect(component.applicationNode.averages.length).toBe(1);
            const added = component.applicationNode.averages[0];
            expect(added.mode).toBe('scalar');
            expect(added.duration).toEqual(valueInput(1));
            expect(added.frequency).toEqual(valueInput(100));
            expect(isVariableDeclaration(added.variable) && added.variable.name).toBe('force_moving_avg');
            expect(updateNode).toHaveBeenCalledWith(component.applicationNode);
            expect(component.rows.length).toBe(1);
        });

        it('gives every moving average its own variable name', async () => {
            load();
            await component.addAverage();
            await component.addAverage();
            expect(createVariable.calls.allArgs().map((args) => args[0])).toEqual(['force_moving_avg', 'force_moving_avg_2']);
            expect(new Set(component.applicationNode.averages.map((item) => item.id)).size).toBe(2);
        });

        it('removes a moving average, and its variable with it', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg'), entry('b', 'b_avg')] };
            load();
            await component.removeAverage(row('a'));
            expect(component.applicationNode.averages.map((item) => item.id)).toEqual(['b']);
            expect(component.rows.map((item) => item.id)).toEqual(['b']);
            expect(updateNode).toHaveBeenCalledWith(component.applicationNode);
        });

        it('keeps every change when several are made at once', async () => {
            load();
            await Promise.all([component.addAverage(), component.addAverage(), component.addAverage()]);
            expect(component.applicationNode.averages.length).toBe(3);
            expect(updateNode).toHaveBeenCalledTimes(3);
        });

        it('does not stop saving after one update failed', async () => {
            spyOn(console, 'error');
            load();
            createVariable.and.rejectWith(new Error('no'));
            await component.addAverage();
            expect(component.applicationNode.averages.length).toBe(0);
            createVariable.and.callFake(async (name: string, type: VariableDeclaration['valueType']) => declaration(name, type));
            await component.addAverage();
            expect(component.applicationNode.averages.length).toBe(1);
        });
    });

    describe('mode', () => {
        it('creates a variable of the new type, with the suggested name for that mode', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'force_moving_avg')] };
            load();
            await component.selectMode(row('a'), { value: 'pose' });

            const updated = component.applicationNode.averages[0];
            expect(updated.mode).toBe('pose');
            expect(createVariable).toHaveBeenCalledWith('force_torque_moving_avg', 'pose');
            expect(isVariableDeclaration(updated.variable) && updated.variable.valueType).toBe('pose');
            expect(updateNode).toHaveBeenCalledWith(component.applicationNode);
        });

        it('keeps a variable name the user chose', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'my_force')] };
            load();
            await component.selectMode(row('a'), { value: 'pose' });
            expect(createVariable).toHaveBeenCalledWith('my_force', 'pose');
        });

        it('ignores the mode that is already selected, and unknown modes', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            await component.selectMode(row('a'), { value: 'scalar' });
            await component.selectMode(row('a'), { value: 'sideways' });
            expect(createVariable).not.toHaveBeenCalled();
            expect(updateNode).not.toHaveBeenCalled();
        });

        it('changes only the moving average that was edited', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg'), entry('b', 'b_avg')] };
            load();
            await component.selectMode(row('b'), { value: 'pose' });
            expect(component.applicationNode.averages[0].mode).toBe('scalar');
            expect(component.applicationNode.averages[1].mode).toBe('pose');
        });
    });

    describe('result variable', () => {
        it('points the moving average at an existing application variable of the right type', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            await component.selectVariable(row('a'), { value: 'shared_float' });

            const variable = component.applicationNode.averages[0].variable;
            expect(isVariableReference(variable) && variable.id).toBe('id-shared_float');
            expect(row('a').variableSelection).toBe('shared_float');
            expect(row('a').ownsVariable).toBeFalse();
            expect(updateNode).toHaveBeenCalledWith(component.applicationNode);
        });

        it('does not select a program variable, a variable of another type or one that does not exist', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            await component.selectVariable(row('a'), { value: 'prog_float' });
            await component.selectVariable(row('a'), { value: 'shared_pose' });
            await component.selectVariable(row('a'), { value: 'missing' });
            expect(updateNode).not.toHaveBeenCalled();
        });

        it('renames the variable the node declares', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            await component.createVariable(row('a'), 'better_name');

            expect(renameVariable).toHaveBeenCalledWith(declaration('a_avg'), 'better_name');
            expect(createVariable).not.toHaveBeenCalled();
            expect(row('a').variableSelection).toBe('better_name');
            expect(updateNode).toHaveBeenCalled();
        });

        it('creates a new variable when the moving average points at a variable declared elsewhere', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg', { variable: { id: 'id-shared_float', _IDENTIFIER: 'VariableReference' } })] };
            load();
            await component.createVariable(row('a'), 'mine');

            expect(createVariable).toHaveBeenCalledWith('mine', 'float');
            expect(renameVariable).not.toHaveBeenCalled();
            expect(row('a').ownsVariable).toBeTrue();
        });

        it('rejects names PolyScope X does not accept and names that are taken', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg'), entry('b', 'b_avg')] };
            load();
            await component.createVariable(row('a'), '1bad');
            await component.createVariable(row('a'), 'shared_float');
            await component.createVariable(row('a'), 'b_avg');
            await component.createVariable(row('a'), '   ');
            expect(renameVariable).not.toHaveBeenCalled();
            expect(updateNode).not.toHaveBeenCalled();
        });

        it('validates names in the name field, and lets a variable keep its own name', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            const [validate] = component.nameValidatorsFor(row('a'));
            expect(validate('a_avg')).toBeNull();
            expect(validate('fresh_name')).toBeNull();
            expect(validate('shared_float')).toBeTruthy();
            expect(validate('1bad')).toBeTruthy();
            expect(validate('')).toBeTruthy();
            expect(component.nameValidatorsFor(row('a'))).toBe(component.nameValidatorsFor(row('a')));
        });

        it('offers to rename a variable the node declares, and to make a new one otherwise', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg'), entry('b', 'b_avg', { variable: { id: 'id-shared_float', _IDENTIFIER: 'VariableReference' } })] };
            load();
            expect(component.createIconFor(row('a'))).toBe('pencil');
            expect(component.createIconFor(row('b'))).toBe('plus');
            expect(component.createLabelFor(row('a'))).not.toBe(component.createLabelFor(row('b')));
        });
    });

    describe('duration and frequency', () => {
        beforeEach(() => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
        });

        it('stores a typed duration and frequency', async () => {
            await component.setDuration(row('a'), { selectedType: 'VALUE', value: '2.5' });
            await component.setFrequency(row('a'), { selectedType: 'VALUE', value: 20 });

            const updated = component.applicationNode.averages[0];
            expect(updated.duration).toEqual(valueInput(2.5));
            expect(updated.frequency).toEqual(valueInput(20));
            expect(row('a').durationValue).toEqual({ selectedType: 'VALUE', value: '2.5' });
            expect(updateNode).toHaveBeenCalledTimes(2);
        });

        it('keeps a typed value that is not a number, and marks it', async () => {
            await component.setDuration(row('a'), { selectedType: 'VALUE', value: 'abc' });
            expect(component.applicationNode.averages[0].duration.value).toBe('abc');
            expect(row('a').durationValid).toBeFalse();
            expect(row('a').frequencyValid).toBeTrue();
            expect(row('a').problem).toContain('Averaging time');
        });

        it('stores an application variable as a reference, so it survives a rename', async () => {
            await component.setDuration(row('a'), { selectedType: 'VARIABLE', value: 'win_time' });

            expect(component.applicationNode.averages[0].duration).toEqual({
                selectedType: 'VARIABLE',
                value: 'win_time',
                reference: { id: 'id-win_time', _IDENTIFIER: 'VariableReference' },
            });
            expect(row('a').durationValue).toEqual({ selectedType: 'VARIABLE', value: 'win_time' });
            expect(row('a').durationValid).toBeTrue();
            expect(row('a').problem).toBeUndefined();
        });

        it('does not take a number from a program variable, a deleted variable or one that is not a number', async () => {
            for (const name of ['prog_float', 'deleted_float', 'shared_pose']) {
                await component.setDuration(row('a'), { selectedType: 'VARIABLE', value: name });
                expect(component.applicationNode.averages[0].duration.reference).toBeUndefined();
                expect(row('a').durationValid).toBeFalse();
            }
        });

        it('accepts an integer application variable', async () => {
            await component.setFrequency(row('a'), { selectedType: 'VARIABLE', value: 'rate_int' });
            expect(component.applicationNode.averages[0].frequency.reference?.id).toBe('id-rate_int');
            expect(row('a').frequencyValid).toBeTrue();
        });

        it('stores an expression', async () => {
            await component.setFrequency(row('a'), { selectedType: 'EXPRESSION', value: 'win_time * 10' });
            expect(component.applicationNode.averages[0].frequency).toEqual({ selectedType: 'EXPRESSION', value: 'win_time * 10' });
            expect(row('a').frequencyValid).toBeTrue();
        });

        it('shows the new name of a renamed variable', () => {
            const renamed = description('win_time_renamed', 'float');
            renamed.reference = { id: 'id-win_time', _IDENTIFIER: 'VariableReference' };
            component.applicationAPI = {
                ...component.applicationAPI,
                variableService: { ...component.applicationAPI.variableService, variables: () => of([renamed]) },
            } as unknown as ApplicationPresenterAPI;
            component.applicationNode = {
                ...node,
                averages: [entry('a', 'a_avg', { duration: { selectedType: 'VARIABLE', value: 'win_time', reference: renamed.reference } })],
            };
            component.ngOnChanges({
                applicationAPI: new SimpleChange(undefined, component.applicationAPI, false),
                applicationNode: new SimpleChange(node, component.applicationNode, false),
            });
            expect(row('a').durationValue).toEqual({ selectedType: 'VARIABLE', value: 'win_time_renamed' });
        });

        it('has validators that report limits in a message', () => {
            const [duration] = component.durationValidators;
            const [frequency] = component.frequencyValidators;
            expect(duration('1')).toBeNull();
            expect(duration('0')).toBeTruthy();
            expect(duration('4000')).toBeTruthy();
            expect(frequency('100')).toBeNull();
            expect(frequency('0.01')).toBeTruthy();
            expect(frequency('600')).toBeTruthy();
            expect(frequency('abc')).toBeTruthy();
        });
    });

    describe('verbose mode', () => {
        /** The event a toggle switch emits: the change event of its checkbox. */
        function changeEvent(checked: boolean): Event {
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = checked;
            let captured: Event | undefined;
            input.addEventListener('change', (event) => (captured = event));
            input.dispatchEvent(new Event('change'));
            return captured as Event;
        }

        function toggle(): (HTMLElement & { toggled: boolean }) | null {
            return (fixture.nativeElement as HTMLElement).querySelector('[data-testid="verbose-toggle"]') as (HTMLElement & { toggled: boolean }) | null;
        }

        it('is off for a new node', () => {
            load();
            fixture.detectChanges();
            expect(component.verbose).toBeFalse();
            expect(component.debugMode).toBe(DEBUG_MODE);
        });

        if (DEBUG_MODE) {
            it('shows a switch at the bottom, below the moving averages, with its explanation', () => {
                node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
                load();
                fixture.detectChanges();
                const element: HTMLElement = fixture.nativeElement;
                const sections = Array.from(element.querySelectorAll('section'));
                expect(sections[sections.length - 1].getAttribute('data-testid')).toBe('verbose-section');
                expect(sections[sections.length - 1].contains(toggle())).toBeTrue();
                expect(element.querySelector('[data-testid="verbose-description"]')).not.toBeNull();
                expect(toggle()?.toggled).toBeFalse();
            });

            it('shows the switch also when there are no moving averages', () => {
                load();
                fixture.detectChanges();
                expect(toggle()).not.toBeNull();
            });

            it('shows the stored state', () => {
                node = { ...emptyNode(), verbose: true };
                load();
                fixture.detectChanges();
                expect(component.verbose).toBeTrue();
                expect(toggle()?.toggled).toBeTrue();
            });
        } else {
            it('hides the switch and its description, including when verbose mode is already stored', () => {
                node = { ...emptyNode(), averages: [entry('a', 'a_avg')], verbose: true };
                load();
                fixture.detectChanges();
                const element: HTMLElement = fixture.nativeElement;
                expect(component.verbose).toBeTrue();
                expect(element.querySelector('[data-testid="verbose-section"]')).toBeNull();
                expect(element.querySelector('[data-testid="verbose-toggle"]')).toBeNull();
                expect(element.querySelector('[data-testid="verbose-description"]')).toBeNull();
            });

            it('hides the switch when there are no moving averages', () => {
                load();
                fixture.detectChanges();
                expect(toggle()).toBeNull();
                expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="verbose-description"]')).toBeNull();
            });
        }

        it('turns on and saves the node when the switch is switched on', async () => {
            load();
            await component.setVerbose(changeEvent(true));
            expect(component.applicationNode.verbose).toBeTrue();
            expect(component.verbose).toBeTrue();
            expect(updateNode).toHaveBeenCalledWith(component.applicationNode);
            expect(updateNode).toHaveBeenCalledTimes(1);
        });

        it('turns off and saves the node when the switch is switched off', async () => {
            node = { ...emptyNode(), verbose: true };
            load();
            await component.setVerbose(changeEvent(false));
            expect(component.applicationNode.verbose).toBeFalse();
            expect(updateNode).toHaveBeenCalledTimes(1);
        });

        it('also takes the new state itself', async () => {
            load();
            await component.setVerbose(true);
            expect(component.verbose).toBeTrue();
        });

        it('does not save when nothing changes, or when the event says nothing', async () => {
            load();
            await component.setVerbose(false);
            await component.setVerbose({});
            await component.setVerbose(undefined);
            await component.setVerbose(changeEvent(false));
            expect(updateNode).not.toHaveBeenCalled();
        });

        it('keeps the moving averages when it changes', async () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg'), entry('b', 'b_avg')] };
            load();
            await component.setVerbose(true);
            expect(component.applicationNode.averages.map((item) => item.id)).toEqual(['a', 'b']);
            expect(component.rows.map((item) => item.id)).toEqual(['a', 'b']);
        });

        it('does not lose the setting when a moving average is added afterwards', async () => {
            load();
            await component.setVerbose(true);
            await component.addAverage();
            expect(component.applicationNode.verbose).toBeTrue();
            expect(component.applicationNode.averages.length).toBe(1);
        });
    });

    describe('problems', () => {
        it('shows nothing for a moving average that can run', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg')] };
            load();
            expect(row('a').problem).toBeUndefined();
        });

        it('says why a moving average cannot run', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg', { duration: valueInput(0) })] };
            load();
            expect(row('a').problem).toContain('Averaging time');
            fixture.detectChanges();
            expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="problem"]')).not.toBeNull();
        });

        it('reports a variable that does not exist any more', () => {
            node = { ...emptyNode(), averages: [entry('a', 'a_avg', { variable: { id: 'gone', _IDENTIFIER: 'VariableReference' } })] };
            load();
            expect(row('a').problem).toBe('Variable not found');
        });

        it('reports a variable two moving averages write to', () => {
            const shared = declaration('same');
            node = { ...emptyNode(), averages: [entry('a', 'same', { variable: shared }), entry('b', 'same', { variable: shared })] };
            load();
            expect(row('a').problem).toBeUndefined();
            expect(row('b').problem).toBe('Variable is already used by another average');
        });
    });
});
