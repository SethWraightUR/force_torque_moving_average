/// <reference lib="webworker" />
import {
    ApplicationBehaviorAPI,
    ApplicationBehaviors,
    ApplicationNode,
    ApplicationVariable,
    isVariableReference,
    OptionalPromise,
    registerApplicationBehavior,
    ScriptBuilder,
    VariableDeclaration,
    VariableReference,
} from '@universal-robots/contribution-api';
import { SelectedInput } from '@universal-robots/ui-models';
import { firstValueFrom } from 'rxjs';
import {
    emptyNode,
    generateApplicationPreamble,
    normalizeNode,
    ResolvedEntries,
    ResolvedMovingAverageVariable,
    resolveApplicationVariableByName,
} from './ft-moving-average.logic';
import { FtNumberInput } from '../ft-average-program-node/ft-average-program-node.node';
import { FtMovingAverageApplicationNodeNode } from './ft-moving-average-application-node.node';

// This file only connects the node to PolyScope X. The logic lives in ft-moving-average.logic.ts.

let cachedBehaviorApi: ApplicationBehaviorAPI | undefined;

function behaviorApi(): ApplicationBehaviorAPI {
    if (!cachedBehaviorApi) {
        cachedBehaviorApi = new ApplicationBehaviorAPI(self);
    }
    return cachedBehaviorApi;
}

/**
 * Looks up the name and state of a referenced variable. A declaration carries its own name, so it needs no lookup.
 * `undefined` means the variable cannot be found.
 */
async function resolveVariable(variable: VariableDeclaration | VariableReference | undefined): Promise<ResolvedMovingAverageVariable | undefined> {
    if (!isVariableReference(variable)) {
        return undefined;
    }
    try {
        const description = await behaviorApi().variableService.getVariableDescription(variable);
        if (!description?.name) {
            return undefined;
        }
        return {
            name: description.name,
            valueType: description.valueType,
            isDeleted: description.isDeleted === true,
            isSuppressed: description.programNodeMetadata?.isSuppressed === true,
            declaredByProgramNode: !!description.programNodeMetadata,
        };
    } catch {
        return undefined;
    }
}

/** The application variables made in PolyScope X, or none when they cannot be read. */
async function readApplicationVariables(): Promise<Record<string, ApplicationVariable>> {
    try {
        const service = behaviorApi().applicationVariablesService;
        return typeof service?.applicationVariables === 'function' ? ((await firstValueFrom(service.applicationVariables())) ?? {}) : {};
    } catch {
        return {};
    }
}

/**
 * Looks up the variable a duration or frequency is taken from. A variable with a reference is looked up by it.
 * An application variable made in PolyScope X has no reference, so it is looked up by its name.
 */
async function resolveNumberVariable(
    input: FtNumberInput | undefined,
    applicationVariables: () => Promise<Record<string, ApplicationVariable>>,
): Promise<ResolvedMovingAverageVariable | undefined> {
    if (input?.reference) {
        return resolveVariable(input.reference);
    }
    return input?.selectedType === SelectedInput.VARIABLE ? resolveApplicationVariableByName(input.value, await applicationVariables()) : undefined;
}

/** Looks up every variable the entries of the node refer to. */
async function resolveEntries(node: FtMovingAverageApplicationNodeNode): Promise<ResolvedEntries> {
    const resolved: ResolvedEntries = {};
    // The application variables are read once, and only when an entry needs them.
    let applicationVariables: Promise<Record<string, ApplicationVariable>> | undefined;
    const readOnce = () => (applicationVariables ??= readApplicationVariables());
    for (const entry of node.averages ?? []) {
        const [variable, duration, frequency] = await Promise.all([
            resolveVariable(entry.variable),
            resolveNumberVariable(entry.duration, readOnce),
            resolveNumberVariable(entry.frequency, readOnce),
        ]);
        resolved[entry.id] = { variable, duration, frequency };
    }
    return resolved;
}

/** A new node has no moving averages. The user adds them. */
const createApplicationNode = (): OptionalPromise<FtMovingAverageApplicationNodeNode> => emptyNode();

/**
 * Defines the functions the "Force/Torque Average" program nodes call, and starts the thread that keeps every
 * moving average up to date, at the start of every program.
 */
const generatePreamble = async (node: ApplicationNode): Promise<ScriptBuilder> => {
    const movingAverageNode = node as FtMovingAverageApplicationNodeNode;
    return generateApplicationPreamble(movingAverageNode, await resolveEntries(movingAverageNode));
};

/** Fills in anything a loaded node does not have. Entries that have no variable cannot be repaired and are dropped. */
const upgradeApplicationNode = (loadedNode: ApplicationNode): FtMovingAverageApplicationNodeNode =>
    normalizeNode(loadedNode as Partial<FtMovingAverageApplicationNodeNode>);

const behaviors: ApplicationBehaviors = {
    factory: createApplicationNode,
    generatePreamble,
    upgradeNode: upgradeApplicationNode,
};

registerApplicationBehavior(behaviors);
