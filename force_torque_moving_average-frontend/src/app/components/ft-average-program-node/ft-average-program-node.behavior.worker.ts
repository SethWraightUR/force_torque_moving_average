/// <reference lib="webworker" />
import {
    isVariableDeclaration,
    isVariableReference,
    OptionalPromise,
    ProgramBehaviorAPI,
    ProgramBehaviors,
    ProgramNode,
    registerProgramBehavior,
    ValidationResponse,
    VariableDeclaration,
    VariableReference,
} from '@universal-robots/contribution-api';
import {
    DEFAULT_MODE,
    DEFAULT_VARIABLE_NAMES,
    ftAverageLabel,
    generateFtAveragePreamble,
    generateFtAverageScript,
    normalizeFtAverageNode,
    ResolvedInputs,
    ResolvedVariable,
    validateFtAverageNode,
    variableTypeForMode,
} from './ft-average-program-node.logic';
import { FtAverageProgramNodeNode } from './ft-average-program-node.node';
import {
    FT_MOVING_AVERAGE_APPLICATION_NODE_TYPE,
    FtMovingAverageApplicationNodeNode,
} from '../ft-moving-average-application-node/ft-moving-average-application-node.node';

// This file only connects the node to PolyScope X. The logic lives in ft-average-program-node.logic.ts.

let cachedBehaviorApi: ProgramBehaviorAPI | undefined;

function behaviorApi(): ProgramBehaviorAPI {
    if (!cachedBehaviorApi) {
        cachedBehaviorApi = new ProgramBehaviorAPI(self);
    }
    return cachedBehaviorApi;
}

/** Looks up the name and state of a referenced variable. A declaration carries its own name, so it needs no lookup. */
async function resolveVariable(variable: VariableDeclaration | VariableReference | undefined): Promise<ResolvedVariable | undefined> {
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
        };
    } catch {
        return undefined;
    }
}

const resolveNodeVariable = (node: FtAverageProgramNodeNode) => resolveVariable(node?.parameters?.variable);

/** Looks up the variables the duration and the frequency are taken from. A typed value or an expression has none. */
async function resolveNodeInputs(node: FtAverageProgramNodeNode): Promise<ResolvedInputs> {
    const [duration, frequency] = await Promise.all([
        resolveVariable(node?.parameters?.duration?.reference),
        resolveVariable(node?.parameters?.frequency?.reference),
    ]);
    return { duration, frequency };
}

/**
 * Whether verbose mode is on. The setting is kept on the application node, so it is the same for every
 * node of this URCap. When it cannot be read, the script is generated without the extra comments.
 */
async function readVerbose(): Promise<boolean> {
    try {
        const applicationNode = (await behaviorApi().applicationService.getApplicationNode(FT_MOVING_AVERAGE_APPLICATION_NODE_TYPE)) as
            | Partial<FtMovingAverageApplicationNodeNode>
            | undefined;
        return applicationNode?.verbose === true;
    } catch {
        return false;
    }
}

/** A new node averages the scalar force and creates its own float variable for the result. */
const createProgramNode = async (): Promise<FtAverageProgramNodeNode> => {
    const variable = await behaviorApi().variableService.createVariable(
        DEFAULT_VARIABLE_NAMES[DEFAULT_MODE],
        variableTypeForMode(DEFAULT_MODE),
    );
    return normalizeFtAverageNode(undefined, variable);
};

/**
 * Fills in anything a loaded node does not have. A variable already on the node is kept;
 * a new one is only created when the node has none, so loading never adds stray variables.
 */
const upgradeNode = async (loadedNode: ProgramNode): Promise<FtAverageProgramNodeNode> => {
    const existing = (loadedNode as Partial<FtAverageProgramNodeNode>).parameters?.variable;
    const variable =
        isVariableDeclaration(existing) || isVariableReference(existing)
            ? existing
            : await behaviorApi().variableService.createVariable(DEFAULT_VARIABLE_NAMES[DEFAULT_MODE], variableTypeForMode(DEFAULT_MODE));
    return normalizeFtAverageNode(loadedNode as Partial<FtAverageProgramNodeNode>, variable);
};

const behaviors: ProgramBehaviors<FtAverageProgramNodeNode> = {
    programNodeLabel: async (node) => ftAverageLabel(node, await resolveNodeVariable(node), await resolveNodeInputs(node)),
    factory: createProgramNode,
    generateCodePreamble: async (node) =>
        generateFtAveragePreamble(node, await resolveNodeVariable(node), await resolveNodeInputs(node), await readVerbose()),
    generateCodeBeforeChildren: async (node) =>
        generateFtAverageScript(node, await resolveNodeVariable(node), await resolveNodeInputs(node), await readVerbose()),
    validator: async (node): Promise<ValidationResponse> =>
        validateFtAverageNode(node, await resolveNodeVariable(node), await resolveNodeInputs(node)),
    allowsChild: (): OptionalPromise<boolean> => false,
    upgradeNode,
};

registerProgramBehavior(behaviors);
