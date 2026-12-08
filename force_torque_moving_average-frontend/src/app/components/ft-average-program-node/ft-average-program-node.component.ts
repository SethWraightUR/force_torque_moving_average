import { ChangeDetectionStrategy, ChangeDetectorRef, Component, inject, Input, OnChanges, OnDestroy, SimpleChanges } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import {
    isVariableDeclaration,
    isVariableReference,
    ProgramPresenter,
    ProgramPresenterAPI,
    RobotSettings,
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
    DEFAULT_DURATION_SECONDS,
    DEFAULT_FREQUENCY_HZ,
    DEFAULT_MODE,
    DEFAULT_VARIABLE_NAMES,
    isMode,
    isVariableName,
    MAX_DURATION_SECONDS,
    MAX_FREQUENCY_HZ,
    MIN_FREQUENCY_HZ,
    normalizeNumberInput,
    NumberError,
    NumberField,
    numberInputProblem,
    parseNumber,
    ResolvedVariable,
    variableTypeForMode,
} from './ft-average-program-node.logic';
import { FtAverageMode, FtAverageProgramNodeNode, FtNumberInput } from './ft-average-program-node.node';

/** Modes in the order they are offered. */
const MODES: FtAverageMode[] = ['scalar', 'pose'];

@Component({
    templateUrl: './ft-average-program-node.component.html',
    styleUrls: ['./ft-average-program-node.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
    standalone: false,
})
export class FtAverageProgramNodeComponent implements OnChanges, OnDestroy, ProgramPresenter {
    @Input() presenterAPI!: ProgramPresenterAPI;
    @Input() robotSettings!: RobotSettings;
    @Input() contributedNode!: FtAverageProgramNodeNode;

    /** Stable arrays: a new array on every check makes the dropdown rebuild its open menu. */
    modeOptions: DropdownOption[] = [];
    variableOptions: DropdownOption[] = [];
    variableCreateLabel = '';
    variableCreateIcon = 'pencil';

    /** What the duration and frequency fields show. Replaced only when it changes, so the fields are not rebuilt. */
    durationValue: TabInputValue = { selectedType: SelectedInput.VALUE, value: String(DEFAULT_DURATION_SECONDS) };
    frequencyValue: TabInputValue = { selectedType: SelectedInput.VALUE, value: String(DEFAULT_FREQUENCY_HZ) };
    durationValid = true;
    frequencyValid = true;
    /** The numeric variables a duration or frequency can be taken from. */
    numberVariables: TabInputVariable[] = [];
    /** The number fields list only variables of these types, so integers must be named next to floats. */
    readonly numberValueTypes: TabInputValueType[] = ['float', 'integer'];
    /** What the expression editor offers: variables, functions and so on. */
    expressionInsertables?: TabInputInsertableModel;

    /**
     * Validators of the number fields. They return a translated message, or null when the text is fine.
     * The fields apply them to a typed value only, not to a variable or an expression.
     */
    readonly durationValidators: InputValidator[] = [(value) => this.numberMessage(checkDuration(value), 'duration')];
    readonly frequencyValidators: InputValidator[] = [(value) => this.numberMessage(checkFrequency(value), 'frequency')];

    /** Rejects names that are not valid identifiers, or that another variable already uses. */
    readonly variableNameValidator: InputValidator<string> = (name) => {
        const next = name.trim();
        if (!isVariableName(next)) {
            return this.translateService.instant('presenter.ft-average.variable.name-invalid');
        }
        const current = this.contributedNode?.parameters?.variable;
        const ownName = isVariableDeclaration(current) ? current.name : '';
        const taken = this.variables.some((variable) => variable.name === next && variable.isDeleted !== true);
        return next !== ownName && taken ? this.translateService.instant('presenter.ft-average.variable.name-taken') : null;
    };

    private variables: VariableDescriptionWithReference[] = [];
    private variablesSubscription?: Subscription;
    private watchedPresenter?: ProgramPresenterAPI;
    private destroyed = false;
    /** Name of the referenced variable, once resolved. */
    private referencedName = '';

    protected readonly translateService = inject(TranslateService);
    protected readonly cd = inject(ChangeDetectorRef);

    async ngOnChanges(changes: SimpleChanges): Promise<void> {
        if (changes.contributedNode) {
            this.ensureShape();
        }
        if (changes.robotSettings?.currentValue) {
            await this.useLanguage(changes);
        }
        if ((changes.presenterAPI || changes.contributedNode) && this.presenterAPI && this.contributedNode) {
            this.watchVariables();
            await this.ensureVariable();
            await this.resolveReferenceName();
        }
        if (changes.presenterAPI && this.presenterAPI) {
            await this.loadInsertables();
        }
        this.refreshOptions();
        this.cd.detectChanges();
    }

    ngOnDestroy(): void {
        this.destroyed = true;
        this.variablesSubscription?.unsubscribe();
    }

    /** The mode currently selected. */
    get mode(): FtAverageMode {
        return this.contributedNode?.parameters?.mode ?? DEFAULT_MODE;
    }

    /** Name of the variable that receives the result. A reference is resolved from the program variable list. */
    get variableSelection(): string | null {
        const variable = this.contributedNode?.parameters?.variable;
        if (isVariableDeclaration(variable)) {
            return variable.name || null;
        }
        return this.referencedName || null;
    }

    /** Selects what is measured. The result variable has a different type in each mode, so a new one is made. */
    async selectMode(event: unknown): Promise<void> {
        const next = optionValue(event);
        const parameters = this.contributedNode?.parameters;
        if (!isMode(next) || !parameters || next === parameters.mode) {
            return;
        }
        const previous = parameters.mode;
        parameters.mode = next;
        if (this.presenterAPI) {
            const current = parameters.variable;
            // Keep a name the user chose. A default name follows the mode.
            const name =
                isVariableDeclaration(current) && current.name && current.name !== DEFAULT_VARIABLE_NAMES[previous]
                    ? current.name
                    : DEFAULT_VARIABLE_NAMES[next];
            parameters.variable = await this.presenterAPI.variableService.createVariable(name, variableTypeForMode(next));
            this.referencedName = '';
        }
        this.refreshOptions();
        await this.saveNode();
    }

    /** Points the node at an existing variable of the right type. */
    async selectVariable(event: unknown): Promise<void> {
        const name = optionValue(event);
        const parameters = this.contributedNode?.parameters;
        if (!name || !parameters || name === this.variableSelection) {
            return;
        }
        const selected = this.variables.find((variable) => variable.name === name && this.isListed(variable));
        if (!selected?.reference?.id) {
            return;
        }
        const current = parameters.variable;
        if (isVariableDeclaration(current) && current.id === selected.reference.id) {
            return;
        }
        parameters.variable = { id: selected.reference.id, _IDENTIFIER: 'VariableReference' };
        this.referencedName = selected.name;
        this.refreshOptions();
        await this.saveNode();
    }

    /**
     * Renames the variable this node declares, or creates a new one when the node currently points at a
     * variable declared elsewhere.
     */
    async createVariable(name: unknown): Promise<void> {
        const next = typeof name === 'string' ? name.trim() : '';
        const parameters = this.contributedNode?.parameters;
        if (!next || !parameters || !this.presenterAPI || this.variableNameValidator(next)) {
            return;
        }
        const current = parameters.variable;
        const updated =
            isVariableDeclaration(current) && current.name.trim()
                ? await this.presenterAPI.variableService.renameVariable(current, next)
                : await this.presenterAPI.variableService.createVariable(next, variableTypeForMode(parameters.mode));
        if (!updated) {
            return;
        }
        parameters.variable = updated;
        this.referencedName = '';
        this.refreshOptions();
        await this.saveNode();
    }

    /** Stores the averaging time the user entered, took from a variable, or wrote as an expression. */
    setDuration(value: TabInputValue): Promise<void> {
        return this.setNumber('duration', value);
    }

    /** Stores the sampling frequency the user entered, took from a variable, or wrote as an expression. */
    setFrequency(value: TabInputValue): Promise<void> {
        return this.setNumber('frequency', value);
    }

    /** The create action renames an owned variable and creates a new one when the selection is a reference. */
    refreshVariableCreateLabel(): void {
        const renaming = isVariableDeclaration(this.contributedNode?.parameters?.variable);
        this.variableCreateLabel = this.translateService.instant(
            renaming ? 'presenter.ft-average.variable.rename' : 'presenter.ft-average.variable.new',
        );
        this.variableCreateIcon = renaming ? 'pencil' : 'plus';
    }

    async saveNode(): Promise<void> {
        this.cd.detectChanges();
        if (this.presenterAPI && this.contributedNode) {
            await this.presenterAPI.programNodeService.updateNode(this.contributedNode);
        }
    }

    /**
     * Stores what a number field returned. A variable is stored as a reference, so the node keeps working
     * when the variable is renamed. A typed value that is not a number is kept as typed, so the node reports it.
     */
    private async setNumber(field: NumberField, value: TabInputValue): Promise<void> {
        const parameters = this.contributedNode?.parameters;
        if (!parameters || !value) {
            return;
        }
        const next: FtNumberInput = { selectedType: value.selectedType, value: value.value };
        if (value.selectedType === SelectedInput.VALUE) {
            next.value = parseNumber(value.value) ?? value.value;
        } else if (value.selectedType === SelectedInput.VARIABLE) {
            const variable = this.variables.find((item) => item.name === value.value && this.isNumeric(item));
            next.reference = variable?.reference;
        }
        parameters[field] = next;
        this.refreshOptions();
        await this.saveNode();
    }

    /** The expression editor lists the program variables and functions. It is not available in every context. */
    private async loadInsertables(): Promise<void> {
        try {
            this.expressionInsertables = await this.presenterAPI.expressionEditorService?.getTabInputInsertableModel();
        } catch {
            this.expressionInsertables = undefined;
        }
    }

    private async useLanguage(changes: SimpleChanges): Promise<void> {
        const language = changes.robotSettings.currentValue?.language;
        if (changes.robotSettings.isFirstChange()) {
            this.translateService.use(language);
            this.translateService.setDefaultLang('en');
        }
        await new Promise<void>((resolve) =>
            this.translateService
                .use(language)
                .pipe(first())
                .subscribe({ next: () => resolve(), error: () => resolve() }),
        );
    }

    /** Fills in anything a node saved by an older version does not have. */
    private ensureShape(): void {
        const parameters = this.contributedNode?.parameters;
        if (!parameters) {
            return;
        }
        if (!isMode(parameters.mode)) {
            parameters.mode = DEFAULT_MODE;
        }
        // Version 1.0.0 saved the two numbers under other names.
        const legacy = parameters as { durationSeconds?: unknown; frequencyHz?: unknown };
        parameters.duration = normalizeNumberInput(parameters.duration ?? legacy.durationSeconds, 'duration', DEFAULT_DURATION_SECONDS);
        parameters.frequency = normalizeNumberInput(parameters.frequency ?? legacy.frequencyHz, 'frequency', DEFAULT_FREQUENCY_HZ);
        delete legacy.durationSeconds;
        delete legacy.frequencyHz;
    }

    /** Creates the result variable when the node has none. */
    private async ensureVariable(): Promise<void> {
        const parameters = this.contributedNode?.parameters;
        const variable = parameters?.variable;
        if (!parameters || isVariableReference(variable) || (isVariableDeclaration(variable) && variable.name?.trim())) {
            return;
        }
        parameters.variable = await this.presenterAPI.variableService.createVariable(
            DEFAULT_VARIABLE_NAMES[parameters.mode],
            variableTypeForMode(parameters.mode),
        );
        await this.saveNode();
    }

    private watchVariables(): void {
        if (this.watchedPresenter === this.presenterAPI) {
            return;
        }
        this.variablesSubscription?.unsubscribe();
        this.watchedPresenter = this.presenterAPI;
        if (typeof this.presenterAPI.variableService?.variables !== 'function') {
            return;
        }
        this.variablesSubscription = this.presenterAPI.variableService.variables().subscribe((variables) => {
            if (this.destroyed) {
                return;
            }
            this.variables = Array.isArray(variables) ? variables : [];
            this.refreshOptions();
            this.cd.detectChanges();
        });
    }

    private async resolveReferenceName(): Promise<void> {
        const variable = this.contributedNode?.parameters?.variable;
        if (!isVariableReference(variable)) {
            this.referencedName = '';
            return;
        }
        const known = this.variables.find((item) => item.reference?.id === variable.id);
        if (known) {
            this.referencedName = known.name;
            return;
        }
        try {
            this.referencedName = (await this.presenterAPI.variableService.getVariableDescription(variable))?.name ?? '';
        } catch {
            this.referencedName = '';
        }
    }

    /** A variable a duration or frequency may be taken from: a number that is not deleted or suppressed. */
    private isNumeric(variable: VariableDescriptionWithReference): boolean {
        return (
            (variable.valueType === 'float' || variable.valueType === 'integer') &&
            variable.isDeleted !== true &&
            variable.programNodeMetadata?.isSuppressed !== true
        );
    }

    /** What a number field shows, and the variable it refers to once that is known. */
    private numberState(input: FtNumberInput, field: NumberField): { value: TabInputValue; valid: boolean } {
        let resolved: ResolvedVariable | undefined;
        let value: string | number = input.value;
        if (input.selectedType === SelectedInput.VARIABLE && input.reference) {
            const known = this.variables.find((item) => item.reference?.id === input.reference?.id);
            // A renamed variable shows its new name. A variable that is gone shows the name it had.
            value = known?.name ?? value;
            resolved = known
                ? {
                      name: known.name,
                      valueType: known.valueType,
                      isDeleted: known.isDeleted === true,
                      isSuppressed: known.programNodeMetadata?.isSuppressed === true,
                  }
                : undefined;
        }
        return {
            value: { selectedType: input.selectedType, value: String(value) },
            valid: numberInputProblem(input, field, resolved) === undefined,
        };
    }

    /** A variable the node may write to: right type, not deleted and not suppressed. */
    private isListed(variable: VariableDescriptionWithReference): boolean {
        return (
            variable.valueType === variableTypeForMode(this.mode) &&
            variable.isDeleted !== true &&
            variable.programNodeMetadata?.isSuppressed !== true
        );
    }

    /** Rebuilds the dropdown option lists, keeping the same array when nothing changed. */
    private refreshOptions(): void {
        const modes = MODES.map((mode) => ({ label: this.translateService.instant(`presenter.ft-average.mode.${mode}`), value: mode }));
        if (JSON.stringify(modes) !== JSON.stringify(this.modeOptions)) {
            this.modeOptions = modes;
        }

        const names = this.variables.filter((variable) => this.isListed(variable)).map((variable) => variable.name);
        // The node's own declaration may not be in the program's variable list yet.
        const selected = this.variableSelection;
        if (selected && !names.includes(selected)) {
            names.push(selected);
        }
        const options = names.map((name) => ({ label: name, value: name }));
        if (JSON.stringify(options) !== JSON.stringify(this.variableOptions)) {
            this.variableOptions = options;
        }
        this.refreshNumberFields();
        this.refreshVariableCreateLabel();
    }

    /** Updates what the duration and frequency fields show, keeping the same objects when nothing changed. */
    private refreshNumberFields(): void {
        const parameters = this.contributedNode?.parameters;
        if (parameters?.duration) {
            const duration = this.numberState(parameters.duration, 'duration');
            this.durationValue = sameValue(this.durationValue, duration.value) ? this.durationValue : duration.value;
            this.durationValid = duration.valid;
        }
        if (parameters?.frequency) {
            const frequency = this.numberState(parameters.frequency, 'frequency');
            this.frequencyValue = sameValue(this.frequencyValue, frequency.value) ? this.frequencyValue : frequency.value;
            this.frequencyValid = frequency.valid;
        }
        const variables = this.variables
            .filter((variable) => variable.valueType === 'float' || variable.valueType === 'integer')
            .map((variable) => ({
                name: variable.name,
                valueType: variable.valueType,
                suppressed: variable.programNodeMetadata?.isSuppressed === true,
                isDeleted: variable.isDeleted === true,
            }));
        if (JSON.stringify(variables) !== JSON.stringify(this.numberVariables)) {
            this.numberVariables = variables;
        }
    }

    private numberMessage(error: NumberError | null, field: 'duration' | 'frequency'): string | null {
        if (!error) {
            return null;
        }
        return this.translateService.instant(`presenter.ft-average.errors.${field}-${error}`, {
            max: field === 'duration' ? MAX_DURATION_SECONDS : MAX_FREQUENCY_HZ,
            min: MIN_FREQUENCY_HZ,
        });
    }
}

/** Whether two field values are the same. */
function sameValue(a: TabInputValue, b: TabInputValue): boolean {
    return a.selectedType === b.selectedType && a.value === b.value;
}

/** The value of a dropdown selection, which is the option itself or its value. */
function optionValue(event: unknown): string {
    if (typeof event === 'string') {
        return event;
    }
    const value = (event as { value?: unknown } | null | undefined)?.value;
    return typeof value === 'string' ? value : '';
}
