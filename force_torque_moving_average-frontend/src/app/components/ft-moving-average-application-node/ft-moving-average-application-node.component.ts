import { ChangeDetectionStrategy, ChangeDetectorRef, Component, inject, Input, OnChanges, OnDestroy, SimpleChanges } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import {
    ApplicationPresenter,
    ApplicationPresenterAPI,
    ApplicationVariable,
    isVariableDeclaration,
    isVariableReference,
    RobotSettings,
    VariableDeclaration,
    VariableDescriptionWithReference,
} from '@universal-robots/contribution-api';
import {
    DropdownOption,
    InputValidator,
    SelectedInput,
    TabInputInsertableModel,
    TabInputValue,
    TabInputValueType,
    TabInputVariable,
} from '@universal-robots/ui-models';
import { Subscription } from 'rxjs';
import { first } from 'rxjs/operators';
import {
    checkDuration,
    checkFrequency,
    DEFAULT_MODE,
    isMode,
    MAX_DURATION_SECONDS,
    MAX_FREQUENCY_HZ,
    MIN_FREQUENCY_HZ,
    NumberError,
    parseNumber,
    variableTypeForMode,
} from '../ft-average-program-node/ft-average-program-node.logic';
import { FtAverageMode, FtNumberInput } from '../ft-average-program-node/ft-average-program-node.node';
import { FtMovingAverageApplicationNodeNode, FtMovingAverageEntry } from './ft-moving-average-application-node.node';
import {
    addEntry,
    createEntry,
    DEFAULT_MOVING_AVERAGE_VARIABLE_NAMES,
    isApplicationVariable,
    isNumericType,
    movingAverageProblems,
    NamedVariable,
    namedApplicationVariables,
    numberProblem,
    removeEntry,
    ResolvedEntries,
    ResolvedEntry,
    ResolvedMovingAverageVariable,
    resolveApplicationVariableByName,
    uniqueVariableName,
    updateEntry,
    validateVariableName,
    variableNameForMode,
    withVerbose,
} from './ft-moving-average.logic';

/**
 * Developer-only controls, including the verbose-mode switch, are shown only when this is true.
 * The value is compiled into the URCap and left off, so a normal build does not show the switch.
 * Set it to true and rebuild to show the switch again.
 */
export const DEBUG_MODE = false;

/** Modes in the order they are offered. */
const MODES: FtAverageMode[] = ['scalar', 'pose'];

/** The two numbers of an entry the user can edit. */
type NumberField = 'duration' | 'frequency';

type NodeUpdate = (
    node: FtMovingAverageApplicationNodeNode,
) => FtMovingAverageApplicationNodeNode | Promise<FtMovingAverageApplicationNodeNode>;

/** What one row of the node shows. Rows are kept between refreshes so that the fields are not rebuilt. */
export interface MovingAverageRow {
    id: string;
    mode: FtAverageMode;
    /** Name of the variable that receives the average, or null when there is none to show. */
    variableSelection: string | null;
    /** Application variables the entry may write to. Replaced only when it changes, so an open menu is not rebuilt. */
    variableOptions: DropdownOption[];
    /** Whether the variable is declared by this node, which is what renaming it applies to. */
    ownsVariable: boolean;
    durationValue: TabInputValue;
    frequencyValue: TabInputValue;
    durationValid: boolean;
    frequencyValid: boolean;
    /** What keeps the entry from running, or undefined when it can run. */
    problem?: string;
}

@Component({
    templateUrl: './ft-moving-average-application-node.component.html',
    styleUrls: ['./ft-moving-average-application-node.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
    standalone: false,
})
export class FtMovingAverageApplicationNodeComponent implements ApplicationPresenter, OnChanges, OnDestroy {
    @Input() applicationAPI!: ApplicationPresenterAPI;
    @Input() robotSettings!: RobotSettings;
    @Input() applicationNode!: FtMovingAverageApplicationNodeNode;

    /** Stable arrays: a new array on every check makes a dropdown rebuild its open menu. */
    modeOptions: DropdownOption[] = [];
    rows: MovingAverageRow[] = [];
    /** Application variables a duration or frequency can be taken from. */
    numberVariables: TabInputVariable[] = [];
    /** The number fields list only variables of these types, so integers must be named next to floats. */
    readonly numberValueTypes: TabInputValueType[] = ['float', 'integer'];
    /** What the expression editor offers: application variables, functions and so on. */
    expressionInsertables?: TabInputInsertableModel;

    /** Validators of the number fields. They return a translated message, or null when the text is fine. */
    readonly durationValidators: InputValidator[] = [(value) => this.numberMessage(checkDuration(value), 'duration')];
    readonly frequencyValidators: InputValidator[] = [(value) => this.numberMessage(checkFrequency(value), 'frequency')];

    private variables: VariableDescriptionWithReference[] = [];
    private insertableModel?: TabInputInsertableModel;
    private variablesLoaded = false;
    /** The application variables made in PolyScope X, by name. */
    private applicationVariables: Record<string, ApplicationVariable> = {};
    /** Set while the application variables have been asked for and have not arrived yet. */
    private applicationVariablesPending = false;
    private readonly rowCache = new Map<string, MovingAverageRow>();
    private readonly nameValidators = new Map<string, InputValidator<string>[]>();
    private updateQueue: Promise<void> = Promise.resolve();
    private apiSubscription?: Subscription;
    private subscribedApi?: ApplicationPresenterAPI;

    protected readonly translateService = inject(TranslateService);
    protected readonly cd = inject(ChangeDetectorRef);

    ngOnChanges(changes: SimpleChanges): void {
        if (changes?.robotSettings?.currentValue) {
            if (changes.robotSettings.isFirstChange()) {
                this.translateService.setDefaultLang('en');
            }
            this.translateService
                .use(changes.robotSettings.currentValue.language)
                .pipe(first())
                .subscribe(() => this.refresh());
        }
        if (changes?.applicationAPI?.currentValue) {
            this.subscribeToApi(changes.applicationAPI.currentValue);
        }
        if (changes?.applicationNode) {
            this.refresh();
        }
    }

    ngOnDestroy(): void {
        this.apiSubscription?.unsubscribe();
    }

    /** The validators of the variable name field of a row. They know which name the row's own variable has. */
    nameValidatorsFor(row: MovingAverageRow): InputValidator<string>[] {
        let validators = this.nameValidators.get(row.id);
        if (!validators) {
            validators = [(name) => this.variableNameMessage(row.id, name)];
            this.nameValidators.set(row.id, validators);
        }
        return validators;
    }

    /** The label of the action in the variable dropdown that names the variable: rename it, or make a new one. */
    createLabelFor(row: MovingAverageRow): string {
        return this.translateService.instant(row.ownsVariable ? 'presenter.ft-moving-average.variable.rename' : 'presenter.ft-moving-average.variable.new');
    }

    createIconFor(row: MovingAverageRow): string {
        return row.ownsVariable ? 'pencil' : 'plus';
    }

    /**
     * Whether this build shows the verbose-mode switch. The template reads this copy of {@link DEBUG_MODE},
     * so changing that constant takes effect only after a rebuild.
     */
    readonly debugMode = DEBUG_MODE;

    /** Whether verbose mode is on, which adds plain-English comments to the generated URScript. */
    get verbose(): boolean {
        return this.applicationNode?.verbose === true;
    }

    /**
     * Switches verbose mode on or off. It takes what the toggle switch emits, which is the browser event of
     * its checkbox, or the new state itself.
     */
    setVerbose(event: unknown): Promise<void> {
        const enabled = toggleState(event);
        if (enabled === undefined) {
            return Promise.resolve();
        }
        return this.queueNodeUpdate((node) => (node.verbose === enabled ? node : withVerbose(node, enabled)));
    }

    /** Adds a moving average with a new variable and the defaults of a new "Force/Torque Average" node. */
    addAverage(): Promise<void> {
        return this.queueNodeUpdate(async (node) => {
            const name = uniqueVariableName(DEFAULT_MOVING_AVERAGE_VARIABLE_NAMES[DEFAULT_MODE], this.takenNames(node));
            const variable = await this.applicationAPI.variableService.createVariable(name, variableTypeForMode(DEFAULT_MODE));
            return addEntry(node, createEntry(variable, DEFAULT_MODE));
        });
    }

    /** Removes a moving average. A variable the node declared for it goes with it. */
    removeAverage(row: MovingAverageRow): Promise<void> {
        return this.queueNodeUpdate((node) => removeEntry(node, row.id));
    }

    /**
     * Selects what is measured. The result variable has a different type in each mode, so a new one is made.
     * A name the user chose is kept, and a suggested name follows the mode.
     */
    selectMode(row: MovingAverageRow, event: unknown): Promise<void> {
        const next = optionValue(event);
        return this.queueNodeUpdate(async (node) => {
            const entry = node.averages.find((item) => item.id === row.id);
            if (!entry || !isMode(next) || next === entry.mode) {
                return node;
            }
            const current = isVariableDeclaration(entry.variable) ? entry.variable.name : '';
            const name = variableNameForMode(current, next, this.takenNames(node));
            const variable = await this.applicationAPI.variableService.createVariable(name, variableTypeForMode(next));
            return updateEntry(node, row.id, { mode: next, variable });
        });
    }

    /** Points the moving average at an existing application variable of the right type. */
    selectVariable(row: MovingAverageRow, event: unknown): Promise<void> {
        const name = optionValue(event);
        return this.queueNodeUpdate((node) => {
            const entry = node.averages.find((item) => item.id === row.id);
            const selected = this.variables.find((variable) => variable.name === name && this.isListed(variable, entry?.mode));
            if (!entry || !selected?.reference?.id || name === this.variableName(entry)) {
                return node;
            }
            return updateEntry(node, row.id, { variable: { id: selected.reference.id, _IDENTIFIER: 'VariableReference' } });
        });
    }

    /**
     * Renames the variable the node declares for the moving average, or creates a new one when the moving
     * average currently points at a variable declared elsewhere.
     */
    createVariable(row: MovingAverageRow, name: unknown): Promise<void> {
        const next = typeof name === 'string' ? name.trim() : '';
        return this.queueNodeUpdate(async (node) => {
            const entry = node.averages.find((item) => item.id === row.id);
            if (!entry || !next || this.variableNameMessage(row.id, next)) {
                return node;
            }
            const service = this.applicationAPI.variableService;
            const variable: VariableDeclaration | undefined = isVariableDeclaration(entry.variable)
                ? await service.renameVariable(entry.variable, next)
                : await service.createVariable(next, variableTypeForMode(entry.mode));
            return variable ? updateEntry(node, row.id, { variable }) : node;
        });
    }

    /** Stores the averaging time the user entered, took from a variable, or wrote as an expression. */
    setDuration(row: MovingAverageRow, value: TabInputValue): Promise<void> {
        return this.setNumber(row, 'duration', value);
    }

    /** Stores the sampling frequency the user entered, took from a variable, or wrote as an expression. */
    setFrequency(row: MovingAverageRow, value: TabInputValue): Promise<void> {
        return this.setNumber(row, 'frequency', value);
    }

    /**
     * Stores what a number field returned. A variable is stored as a reference, so the entry keeps working
     * when the variable is renamed. A typed value that is not a number is kept as typed, so the row reports it.
     */
    private setNumber(row: MovingAverageRow, field: NumberField, value: TabInputValue): Promise<void> {
        if (!value) {
            return Promise.resolve();
        }
        const next: FtNumberInput = { selectedType: value.selectedType, value: value.value };
        if (value.selectedType === SelectedInput.VALUE) {
            next.value = parseNumber(value.value) ?? value.value;
        } else if (value.selectedType === SelectedInput.VARIABLE) {
            // A variable PolyScope X lists has a reference. An application variable made in PolyScope X is known by its name only.
            next.reference = this.variables.find((item) => item.name === value.value && this.isNumeric(item))?.reference;
        }
        return this.queueNodeUpdate((node) => updateEntry(node, row.id, { [field]: next }));
    }

    private subscribeToApi(api: ApplicationPresenterAPI): void {
        if (this.subscribedApi === api) {
            return;
        }
        this.subscribedApi = api;
        this.apiSubscription?.unsubscribe();
        this.apiSubscription = new Subscription();
        this.variablesLoaded = false;
        this.applicationVariablesPending = false;
        this.applicationVariables = {};
        if (typeof api.variableService?.variables === 'function') {
            this.apiSubscription.add(
                api.variableService.variables().subscribe((variables) => {
                    this.variablesLoaded = true;
                    this.variables = Array.isArray(variables) ? variables : [];
                    this.refresh();
                }),
            );
        }
        // The variables made in PolyScope X as application variables. They are not all in the list above.
        if (typeof api.applicationVariablesService?.applicationVariables === 'function') {
            this.applicationVariablesPending = true;
            this.apiSubscription.add(
                api.applicationVariablesService.applicationVariables().subscribe((variables) => {
                    this.applicationVariablesPending = false;
                    this.applicationVariables = variables && typeof variables === 'object' ? variables : {};
                    this.refresh();
                }),
            );
        }
        this.loadInsertables(api);
    }

    /** Whether every list of variables has arrived, so that a variable can be checked. */
    private get variablesReady(): boolean {
        return this.variablesLoaded && !this.applicationVariablesPending;
    }

    /**
     * Every application variable: those PolyScope X lists with a reference, and those made as application
     * variables, which are known by name only. A variable that is in both lists is listed once, with its reference.
     */
    private allApplicationVariables(): NamedVariable[] {
        const listed = this.variables
            .filter((variable) => isApplicationVariable(variable) && variable.isDeleted !== true)
            .map((variable) => ({ name: variable.name, valueType: variable.valueType as string }));
        const names = new Set(listed.map((variable) => variable.name));
        return [...listed, ...namedApplicationVariables(this.applicationVariables).filter((variable) => !names.has(variable.name))];
    }

    /** The expression editor lists variables and functions. It is not available in every context. */
    private async loadInsertables(api: ApplicationPresenterAPI): Promise<void> {
        try {
            this.insertableModel = await api.expressionEditorService?.getTabInputInsertableModel();
        } catch {
            this.insertableModel = undefined;
        }
        this.refresh();
    }

    /**
     * Runs node updates one at a time so concurrent edits never overwrite each other, then saves the result
     * to PolyScope X. The view is refreshed when the update has finished, even if it failed.
     */
    private queueNodeUpdate(update: NodeUpdate): Promise<void> {
        this.updateQueue = this.updateQueue
            .then(async () => {
                const updated = await update(this.applicationNode);
                if (updated !== this.applicationNode) {
                    this.applicationNode = updated;
                    await this.applicationAPI.applicationNodeService.updateNode(updated);
                }
            })
            .catch((error) => console.error('F/T Moving Average: failed to update the application node', error))
            .finally(() => this.refresh());
        return this.updateQueue;
    }

    /** Rebuilds everything the template shows from the node and the variables. */
    private refresh(): void {
        this.refreshModes();
        if (this.applicationNode) {
            this.refreshRows();
            this.refreshNumberFields();
        }
        this.cd.detectChanges();
    }

    private refreshModes(): void {
        const modes = MODES.map((mode) => ({ label: this.translateService.instant(`presenter.ft-moving-average.mode.${mode}`), value: mode }));
        if (JSON.stringify(modes) !== JSON.stringify(this.modeOptions)) {
            this.modeOptions = modes;
        }
    }

    private refreshRows(): void {
        const averages = this.applicationNode.averages ?? [];
        const resolved = this.resolveEntries(averages);
        const problems = this.variablesReady ? movingAverageProblems(this.applicationNode, resolved) : {};
        const ids = new Set(averages.map((entry) => entry.id));
        for (const id of [...this.rowCache.keys()]) {
            if (!ids.has(id)) {
                this.rowCache.delete(id);
                this.nameValidators.delete(id);
            }
        }
        this.rows = averages.map((entry) => this.updateRow(entry, resolved[entry.id], problems[entry.id]));
    }

    /** Brings the cached row of an entry up to date. The same objects are kept when nothing changed. */
    private updateRow(entry: FtMovingAverageEntry, resolved: ResolvedEntry, problem: string | undefined): MovingAverageRow {
        let row = this.rowCache.get(entry.id);
        if (!row) {
            row = {
                id: entry.id,
                mode: entry.mode,
                variableSelection: null,
                variableOptions: [],
                ownsVariable: false,
                durationValue: { selectedType: SelectedInput.VALUE, value: '' },
                frequencyValue: { selectedType: SelectedInput.VALUE, value: '' },
                durationValid: true,
                frequencyValid: true,
            };
            this.rowCache.set(entry.id, row);
        }
        row.mode = isMode(entry.mode) ? entry.mode : DEFAULT_MODE;
        row.variableSelection = this.variableName(entry) || null;
        row.ownsVariable = isVariableDeclaration(entry.variable);
        row.problem = problem;

        const options = this.variableOptionsFor(entry);
        if (JSON.stringify(options) !== JSON.stringify(row.variableOptions)) {
            row.variableOptions = options;
        }
        const duration = this.numberState(entry.duration, 'duration', resolved);
        const frequency = this.numberState(entry.frequency, 'frequency', resolved);
        row.durationValue = sameValue(row.durationValue, duration.value) ? row.durationValue : duration.value;
        row.frequencyValue = sameValue(row.frequencyValue, frequency.value) ? row.frequencyValue : frequency.value;
        row.durationValid = duration.valid;
        row.frequencyValid = frequency.valid;
        return row;
    }

    /** The variables the number fields offer, and the expression editor's insertables with only those variables. */
    private refreshNumberFields(): void {
        const variables = this.allApplicationVariables()
            .filter((variable) => isNumericType(variable.valueType))
            .map((variable) => ({ name: variable.name, valueType: variable.valueType as TabInputVariable['valueType'], suppressed: false, isDeleted: false }));
        if (JSON.stringify(variables) !== JSON.stringify(this.numberVariables)) {
            this.numberVariables = variables;
        }
        if (this.insertableModel) {
            // Program variables are not available when the thread starts, so the editor does not offer them.
            const applicationNames = new Set(this.allApplicationVariables().map((variable) => variable.name));
            const offered = (this.insertableModel.variables ?? []).filter((variable) => applicationNames.has(variable.name));
            if (JSON.stringify(offered) !== JSON.stringify(this.expressionInsertables?.variables)) {
                this.expressionInsertables = { ...this.insertableModel, variables: offered };
            }
        }
    }

    /** The name of the variable that receives the average. A reference is resolved from the variable list. */
    private variableName(entry: FtMovingAverageEntry): string {
        if (isVariableDeclaration(entry.variable)) {
            return entry.variable.name ?? '';
        }
        return isVariableReference(entry.variable) ? (this.variables.find((item) => item.reference?.id === entry.variable.id)?.name ?? '') : '';
    }

    /** Names of every variable that exists or that an entry of the node declares. A new name must not be one of them. */
    private takenNames(node: FtMovingAverageApplicationNodeNode): string[] {
        const own = (node?.averages ?? []).map((entry) => (isVariableDeclaration(entry.variable) ? entry.variable.name : ''));
        return [...this.variables.filter((variable) => variable.isDeleted !== true).map((variable) => variable.name), ...own].filter((name) => !!name);
    }

    /** A variable an entry in the given mode may write to: an application variable of the right type that is not deleted. */
    private isListed(variable: VariableDescriptionWithReference, mode: FtAverageMode = DEFAULT_MODE): boolean {
        return variable.valueType === variableTypeForMode(mode) && variable.isDeleted !== true && isApplicationVariable(variable);
    }

    /** A variable a duration or frequency may be taken from: an application variable that is a number and not deleted. */
    private isNumeric(variable: VariableDescriptionWithReference): boolean {
        return (variable.valueType === 'float' || variable.valueType === 'integer') && variable.isDeleted !== true && isApplicationVariable(variable);
    }

    /** The dropdown options of an entry: the variables it may write to, except those another entry already writes to. */
    private variableOptionsFor(entry: FtMovingAverageEntry): DropdownOption[] {
        const usedByOthers = new Set((this.applicationNode?.averages ?? []).filter((other) => other.id !== entry.id).map((other) => this.variableName(other)));
        const names = this.variables
            .filter((variable) => this.isListed(variable, entry.mode) && !usedByOthers.has(variable.name))
            .map((variable) => variable.name);
        // The node's own declaration may not be in the variable list yet.
        const selected = this.variableName(entry);
        if (selected && !names.includes(selected)) {
            names.push(selected);
        }
        return names.map((name) => ({ label: name, value: name }));
    }

    /** What the variables of an entry look like to the checks. Declarations need no lookup. */
    private resolveEntries(averages: FtMovingAverageEntry[]): ResolvedEntries {
        const resolved: ResolvedEntries = {};
        for (const entry of averages) {
            const entryResolved: ResolvedEntry = {
                duration: this.resolveNumberVariable(entry.duration),
                frequency: this.resolveNumberVariable(entry.frequency),
            };
            if (isVariableReference(entry.variable)) {
                entryResolved.variable = this.resolveReference(entry.variable.id);
            }
            resolved[entry.id] = entryResolved;
        }
        return resolved;
    }

    /**
     * The variable a duration or frequency is taken from. A variable PolyScope X lists is found by its reference.
     * An application variable made in PolyScope X has no reference, so it is found by its name.
     */
    private resolveNumberVariable(input: FtNumberInput | undefined): ResolvedMovingAverageVariable | undefined {
        if (input?.reference) {
            return this.resolveReference(input.reference.id);
        }
        return input?.selectedType === SelectedInput.VARIABLE ? resolveApplicationVariableByName(input.value, this.applicationVariables) : undefined;
    }

    private resolveReference(id: string | undefined): ResolvedMovingAverageVariable | undefined {
        const known = id ? this.variables.find((item) => item.reference?.id === id) : undefined;
        return known
            ? {
                  name: known.name,
                  valueType: known.valueType,
                  isDeleted: known.isDeleted === true,
                  isSuppressed: known.programNodeMetadata?.isSuppressed === true,
                  declaredByProgramNode: !isApplicationVariable(known),
              }
            : undefined;
    }

    /** What a number field shows, and whether it is valid. A renamed variable shows its new name. */
    private numberState(input: FtNumberInput, field: NumberField, resolved: ResolvedEntry): { value: TabInputValue; valid: boolean } {
        let value: string | number = input.value;
        if (input.selectedType === SelectedInput.VARIABLE && input.reference) {
            // A variable that is gone shows the name it had.
            value = this.variables.find((item) => item.reference?.id === input.reference?.id)?.name ?? value;
        }
        // A variable cannot be checked before the variable list has arrived. The row shows the other problems.
        const valid = !this.variablesReady || numberProblem(input, field, resolved[field]) === undefined;
        return { value: { selectedType: input.selectedType, value: String(value) }, valid };
    }

    private numberMessage(error: NumberError | null, field: NumberField): string | null {
        if (!error) {
            return null;
        }
        return this.translateService.instant(`presenter.ft-moving-average.errors.${field}-${error}`, {
            max: field === 'duration' ? MAX_DURATION_SECONDS : MAX_FREQUENCY_HZ,
            min: MIN_FREQUENCY_HZ,
        });
    }

    /** Rejects names PolyScope X does not accept, or that another variable already uses. */
    private variableNameMessage(id: string, name: string): string | null {
        const entry = this.applicationNode?.averages?.find((item) => item.id === id);
        const own = entry && isVariableDeclaration(entry.variable) ? entry.variable.name : undefined;
        const error = validateVariableName(name, this.takenNames(this.applicationNode), own);
        return error ? this.translateService.instant(`presenter.ft-moving-average.errors.name-${error}`) : null;
    }
}

/** Whether two field values are the same. */
function sameValue(a: TabInputValue, b: TabInputValue): boolean {
    return a.selectedType === b.selectedType && a.value === b.value;
}

/** The state a toggle switch was switched to, or `undefined` when the event does not say. */
function toggleState(event: unknown): boolean | undefined {
    if (typeof event === 'boolean') {
        return event;
    }
    const target = (event as { target?: unknown } | null | undefined)?.target;
    return target instanceof HTMLInputElement ? target.checked : undefined;
}

/** The value of a dropdown selection, which is the option itself or its value. */
function optionValue(event: unknown): string {
    if (typeof event === 'string') {
        return event;
    }
    const value = (event as { value?: unknown } | null | undefined)?.value;
    return typeof value === 'string' ? value : '';
}
