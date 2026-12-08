import { CUSTOM_ELEMENTS_SCHEMA, SimpleChange } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslateLoader, TranslateModule } from '@ngx-translate/core';
import { Observable, of } from 'rxjs';
import {
    isVariableDeclaration,
    isVariableReference,
    ProgramPresenterAPI,
    VariableDeclaration,
    VariableDescriptionWithReference,
} from '@universal-robots/contribution-api';
import { TabInputInsertableModel } from '@universal-robots/ui-models';
import { valueInput } from './ft-average-program-node.logic';
import { FtAverageProgramNodeComponent } from './ft-average-program-node.component';
import { FT_AVERAGE_PROGRAM_NODE_TYPE, FtAverageProgramNodeNode } from './ft-average-program-node.node';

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

describe('FtAverageProgramNodeComponent', () => {
    let fixture: ComponentFixture<FtAverageProgramNodeComponent>;
    let component: FtAverageProgramNodeComponent;
    let updateNode: jasmine.Spy;
    let createVariable: jasmine.Spy;
    let renameVariable: jasmine.Spy;
    let node: FtAverageProgramNodeNode;
    const insertables = { variables: [], functions: [] } as unknown as TabInputInsertableModel;

    /** Gives the component its node and API the way PolyScope X does. */
    async function load(): Promise<void> {
        component.presenterAPI = {
            variableService: {
                createVariable,
                renameVariable,
                variables: () =>
                    of([
                        description('force_avg', 'float'),
                        description('other_float', 'float'),
                        description('target', 'pose'),
                        description('my_time', 'float'),
                        description('my_count', 'integer'),
                        description('hidden_time', 'float', { programNodeMetadata: { isSuppressed: true } } as Partial<VariableDescriptionWithReference>),
                    ]),
                getVariableDescription: () => Promise.resolve(undefined),
            },
            programNodeService: { updateNode },
            expressionEditorService: { getTabInputInsertableModel: () => Promise.resolve(insertables) },
        } as unknown as ProgramPresenterAPI;
        component.contributedNode = node;
        await component.ngOnChanges({
            presenterAPI: new SimpleChange(undefined, component.presenterAPI, true),
            contributedNode: new SimpleChange(undefined, node, true),
        });
    }

    beforeEach(async () => {
        node = {
            type: FT_AVERAGE_PROGRAM_NODE_TYPE,
            version: '1.0.0',
            parameters: { mode: 'scalar', duration: valueInput(1), frequency: valueInput(100), variable: declaration('force_avg') },
        };

        await TestBed.configureTestingModule({
            declarations: [FtAverageProgramNodeComponent],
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

        fixture = TestBed.createComponent(FtAverageProgramNodeComponent);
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

    it('offers both modes and shows the stored values', async () => {
        await load();
        expect(component.modeOptions.map((option) => option.value)).toEqual(['scalar', 'pose']);
        expect(component.mode).toBe('scalar');
        expect(component.durationValue).toEqual({ selectedType: 'VALUE', value: '1' });
        expect(component.frequencyValue).toEqual({ selectedType: 'VALUE', value: '100' });
        expect(component.durationValid).toBeTrue();
        expect(component.variableSelection).toBe('force_avg');
    });

    it('offers the expression editor and only numeric variables for the number fields', async () => {
        await load();
        expect(component.expressionInsertables).toBe(insertables);
        expect(component.numberVariables.map((variable) => variable.name)).toEqual(['force_avg', 'other_float', 'my_time', 'my_count', 'hidden_time']);
        expect(component.numberVariables.find((variable) => variable.name === 'hidden_time')?.suppressed).toBeTrue();
    });

    it('lets the number fields list integer variables as well as floats', async () => {
        await load();
        fixture.detectChanges();
        const element: HTMLElement = fixture.nativeElement;
        for (const id of ['duration-input', 'frequency-input']) {
            const field = element.querySelector(`[data-testid="${id}"]`) as unknown as { valueType: unknown };
            expect(field.valueType).toEqual(['float', 'integer']);
        }
    });

    it('lists only variables of the right type', async () => {
        await load();
        expect(component.variableOptions.map((option) => option.value)).toEqual(['force_avg', 'other_float', 'my_time']);

        await component.selectMode({ value: 'pose' });
        expect(component.variableOptions.map((option) => option.value)).toEqual(['target', 'force_torque_avg']);
    });

    it('creates a variable of the new type when the mode changes', async () => {
        await load();
        await component.selectMode({ value: 'pose' });

        expect(node.parameters.mode).toBe('pose');
        expect(createVariable).toHaveBeenCalledWith('force_torque_avg', 'pose');
        expect(isVariableDeclaration(node.parameters.variable) && node.parameters.variable.valueType).toBe('pose');
        expect(updateNode).toHaveBeenCalledWith(node);
    });

    it('keeps a variable name the user chose when the mode changes', async () => {
        node.parameters.variable = declaration('my_force');
        await load();
        await component.selectMode({ value: 'pose' });
        expect(createVariable).toHaveBeenCalledWith('my_force', 'pose');
    });

    it('ignores a mode that is already selected', async () => {
        await load();
        await component.selectMode({ value: 'scalar' });
        expect(createVariable).not.toHaveBeenCalled();
        expect(updateNode).not.toHaveBeenCalled();
    });

    it('stores a typed duration and frequency', async () => {
        await load();
        await component.setDuration({ selectedType: 'VALUE', value: '2.5' });
        await component.setFrequency({ selectedType: 'VALUE', value: 20 });

        expect(node.parameters.duration).toEqual(valueInput(2.5));
        expect(node.parameters.frequency).toEqual(valueInput(20));
        expect(component.durationValue).toEqual({ selectedType: 'VALUE', value: '2.5' });
        expect(updateNode).toHaveBeenCalledTimes(2);
    });

    it('stores a variable as a reference, so it survives a rename', async () => {
        await load();
        await component.setDuration({ selectedType: 'VARIABLE', value: 'my_time' });

        expect(node.parameters.duration).toEqual({
            selectedType: 'VARIABLE',
            value: 'my_time',
            reference: { id: 'id-my_time', _IDENTIFIER: 'VariableReference' },
        });
        expect(component.durationValue).toEqual({ selectedType: 'VARIABLE', value: 'my_time' });
        expect(component.durationValid).toBeTrue();
        expect(updateNode).toHaveBeenCalledWith(node);
    });

    it('does not take a duration from a variable that is not a usable number', async () => {
        await load();
        await component.setDuration({ selectedType: 'VARIABLE', value: 'target' });
        expect(node.parameters.duration.reference).toBeUndefined();
        expect(component.durationValid).toBeFalse();

        await component.setFrequency({ selectedType: 'VARIABLE', value: 'hidden_time' });
        expect(node.parameters.frequency.reference).toBeUndefined();
        expect(component.frequencyValid).toBeFalse();
    });

    it('stores an expression', async () => {
        await load();
        await component.setFrequency({ selectedType: 'EXPRESSION', value: 'my_count * 2' });

        expect(node.parameters.frequency).toEqual({ selectedType: 'EXPRESSION', value: 'my_count * 2' });
        expect(component.frequencyValue).toEqual({ selectedType: 'EXPRESSION', value: 'my_count * 2' });
        expect(component.frequencyValid).toBeTrue();
    });

    it('marks an empty expression and an out of range value as invalid', async () => {
        await load();
        await component.setDuration({ selectedType: 'EXPRESSION', value: '' });
        await component.setFrequency({ selectedType: 'VALUE', value: '5000' });

        expect(component.durationValid).toBeFalse();
        expect(component.frequencyValid).toBeFalse();
    });

    it('follows a rename of the variable a number is taken from', async () => {
        node.parameters.duration = {
            selectedType: 'VARIABLE',
            value: 'old_name',
            reference: { id: 'id-my_time', _IDENTIFIER: 'VariableReference' },
        };
        await load();
        expect(component.durationValue).toEqual({ selectedType: 'VARIABLE', value: 'my_time' });
    });

    it('repairs a node saved by version 1.0.0', async () => {
        node.parameters = {
            mode: 'scalar',
            durationSeconds: 3,
            frequencyHz: 25,
            variable: declaration('force_avg'),
        } as unknown as FtAverageProgramNodeNode['parameters'];
        await load();
        expect(node.parameters.duration).toEqual(valueInput(3));
        expect(node.parameters.frequency).toEqual(valueInput(25));
        expect(node.parameters).not.toEqual(jasmine.objectContaining({ durationSeconds: 3 }));
    });

    it('reports a message for invalid numbers', async () => {
        await load();
        expect(component.durationValidators[0]('abc')).toBeTruthy();
        expect(component.durationValidators[0]('1')).toBeNull();
        expect(component.frequencyValidators[0]('0')).toBeTruthy();
        expect(component.frequencyValidators[0]('50')).toBeNull();
    });

    it('points the node at an existing variable of the right type', async () => {
        await load();
        await component.selectVariable({ value: 'other_float' });

        expect(isVariableReference(node.parameters.variable)).toBeTrue();
        expect(node.parameters.variable.id).toBe('id-other_float');
        expect(component.variableSelection).toBe('other_float');
        expect(updateNode).toHaveBeenCalledWith(node);
    });

    it('does not select a variable of the wrong type', async () => {
        await load();
        await component.selectVariable({ value: 'target' });
        expect(isVariableDeclaration(node.parameters.variable)).toBeTrue();
        expect(updateNode).not.toHaveBeenCalled();
    });

    it('renames the variable the node declares', async () => {
        await load();
        await component.createVariable('renamed');

        expect(renameVariable).toHaveBeenCalledWith(declaration('force_avg'), 'renamed');
        expect(component.variableSelection).toBe('renamed');
        expect(updateNode).toHaveBeenCalled();
    });

    it('creates a new variable when the node points at a referenced one', async () => {
        await load();
        await component.selectVariable({ value: 'other_float' });
        await component.createVariable('fresh');

        expect(createVariable).toHaveBeenCalledWith('fresh', 'float');
        expect(isVariableDeclaration(node.parameters.variable)).toBeTrue();
    });

    it('rejects a variable name that is invalid or already used', async () => {
        await load();
        expect(component.variableNameValidator('1abc')).toBeTruthy();
        expect(component.variableNameValidator('other_float')).toBeTruthy();
        expect(component.variableNameValidator('force_avg')).toBeNull();
        expect(component.variableNameValidator('brand_new')).toBeNull();

        await component.createVariable('1abc');
        expect(renameVariable).not.toHaveBeenCalled();
    });

    it('creates a result variable when a node has none', async () => {
        node.parameters.variable = { id: '', name: '', valueType: 'float', _IDENTIFIER: 'VariableDeclaration' };
        await load();
        expect(createVariable).toHaveBeenCalledWith('force_avg', 'float');
        expect(component.variableSelection).toBe('force_avg');
    });
});
