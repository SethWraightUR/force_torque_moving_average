import { ProgramNode, VariableDeclaration, VariableReference } from '@universal-robots/contribution-api';
import { SelectedType } from '@universal-robots/ui-models';

/** Contribution type of the program node. Must match the tag registered in `app.module.ts`. */
export const FT_AVERAGE_PROGRAM_NODE_TYPE = 'com-universal-robots-force-torque-moving-average-ft-average-program-node';

/**
 * Current schema version of the node parameters.
 * 1.0.0 stored `durationSeconds` and `frequencyHz` as plain numbers.
 * 1.1.0 stores `duration` and `frequency` as {@link FtNumberInput}, which can also be a variable or an expression.
 */
export const FT_AVERAGE_PROGRAM_NODE_VERSION = '1.1.0';

/**
 * What the node measures.
 * - `scalar`: the scalar force at the TCP, read with the URScript `force()` command. Result is a float variable.
 * - `pose`: the force/torque on each axis, read with `get_tcp_force()`. Result is a pose variable
 *   `p[Fx, Fy, Fz, TRx, TRy, TRz]`, each element being the average of that axis.
 */
export type FtAverageMode = 'scalar' | 'pose';

/** Variable value type that receives the result for each mode. */
export type FtAverageVariableType = 'float' | 'pose';

/**
 * A number the user typed, took from a variable, or wrote as an expression. It is what the tab input
 * component edits, so `selectedType` and `value` have the same meaning as in `TabInputValue`.
 * - `VALUE`: `value` is the number.
 * - `VARIABLE`: `reference` points at the variable. `value` is the variable's name when it was selected,
 *   kept so something can be shown when the variable cannot be found any more.
 * - `EXPRESSION`: `value` is the expression text.
 */
export interface FtNumberInput {
    selectedType: SelectedType;
    value: string | number;
    reference?: VariableReference;
}

/**
 * Parameters stored on the node.
 * `duration` is how long the node samples for, in seconds, and `frequency` is how many samples are taken per
 * second, in Hz. `variable` receives the average. A declaration is a variable this node creates. A reference
 * points at a variable declared elsewhere in the program.
 */
export interface FtAverageProgramNodeParameters {
    mode: FtAverageMode;
    duration: FtNumberInput;
    frequency: FtNumberInput;
    variable: VariableDeclaration | VariableReference;
}

export interface FtAverageProgramNodeNode extends ProgramNode {
    type: typeof FT_AVERAGE_PROGRAM_NODE_TYPE;
    parameters: FtAverageProgramNodeParameters;
    lockChildren?: boolean;
    allowsChildren?: boolean;
}
