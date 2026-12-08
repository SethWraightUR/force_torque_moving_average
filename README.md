# Force Torque Sensor Moving Average

A PolyScope X URCapX that adds a **Force/Torque Average** program node. When the node runs, it samples the
arm's force/torque sensor for a chosen time at a chosen rate and stores the average in a program variable.

Node settings:

| Setting | Meaning |
| --- | --- |
| Measure | **Scalar force** uses `force()` and stores a float. **Force/torque per axis** uses `get_tcp_force()` and stores a pose `p[Fx, Fy, Fz, TRx, TRy, TRz]` where each element is the average of that axis. |
| Averaging time | Seconds to sample for (greater than 0, at most 3600 s). |
| Sample rate | Samples per second (0.1 to 500 Hz). The node takes `time * rate` samples (at least one), spaced a whole number of controller cycles apart. |
| Result variable | A new variable created by the node (default), or an existing variable of the matching type (float or pose). |

Averaging time and sample rate open the PolyScope X value editor. Besides a typed number, they can take
a numeric variable (float or integer) or an expression. A variable or expression is read when the node runs
and kept within the limits above, so a value outside them is raised or lowered to the nearest limit.

The node blocks the program until the last sample has been taken, then assigns the result.

Source layout (`force_torque_moving_average-frontend/src/app/components/ft-average-program-node/`):

* `*.logic.ts` - limits, validation, labels and URScript generation (pure, unit tested).
* `*.behavior.worker.ts` - connects the logic to PolyScope X (factory, validator, code generation).
* `*.component.*` - the node's settings UI.

## F/T Moving Average application node

An **F/T Moving Average** application node keeps variables continuously updated with a moving average of the
force/torque sensor. Press **Add average** to add a line. Every line has its own variable and settings, and the
settings are the same as the program node's: Measure, Result variable, Averaging time and Sample rate.

The node adds one thread to the preamble of the program. The thread starts with the program and updates every
variable for as long as the program runs:

* The window is the last `time * rate` samples (rounded, at least one). Until it is full, the variable holds the
  average of the samples taken so far.
* Samples are taken every whole number of controller cycles that is closest to `1 / rate`, so never faster than
  once per cycle.
* Averaging time and sample rate can be a typed number, an **application variable** (float or integer) or an
  expression. They are read again at every sample and kept within the program node's limits. The window starts
  again when its size changes. Program variables are not offered, because they do not exist yet when the
  preamble starts.
* The controller has little memory for a script thread ("The stack or heap overflowed"), so the window is not
  kept as a list of every sample. It is kept as **block sums**: the samples are added up in blocks, and only the
  sum of each block is kept (100 blocks at most). A window of up to 100 samples has blocks of one sample, so it is
  exact. A longer window has blocks of `ceil(samples / 100)` samples, and the oldest samples leave the window one
  block at a time. The window then holds the requested number of samples plus fewer than one block, so it is up
  to 1 % longer than requested, and the result differs from the exact average by about as much. The memory
  used does not depend on the time or the rate, so any time up to 3600 s works at any rate.
* The scalar force uses one list of 101 slots at most, and the pose uses six. All averages together are limited
  to 12000 list elements (19 pose averages). A line that would go over is reported and skipped. A line with a
  variable or an expression reserves 101 slots per list.
* The result variable is created by the node (default) or is an existing application variable of the matching
  type. Two lines cannot write to the same variable. A line that cannot run is reported under it and skipped.

Source layout (`force_torque_moving_average-frontend/src/app/components/ft-moving-average-application-node/`):
`*.logic.ts` (validation, node edits and URScript generation, unit tested against a simulated controller),
`*.behavior.worker.ts` (preamble generation) and `*.component.*` (the node's UI). The limits and number parsing
are shared with the program node.

## Test

```shell
npm test
```

## Template notes

This project started from the URCapX Angular contribution template.

## Build and Deploy Sample

To build and deploy this sample, use the commands below. A rebuild of the project is required to see any changes made 
to the source code. If you are deploying the URCap to URSim, ensure that you have started the simulator.

### Dependencies

Run this command to install the dependencies of the project.

```shell
npm install
```

### Build

Run this command to build the contribution type.

```shell
npm run build
```

### Installation

Run this command to install the built URCap to the simulator.

```shell
npm run install-urcap
```

Run this command to install the built URCap to the robot.

```shell
npm run install-urcap -- --host <robot_ip_address>
````


## Further help

Get more help from the included SDK documentation.
