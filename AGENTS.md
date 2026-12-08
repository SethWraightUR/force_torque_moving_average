Agent Instructions & Guidelines:
    Global rules: 
        Do not make changes to this file (AGENTS.md).
    Coding Rules:
        Write clean, readable, commented, and testable code.
        Ensure all code runs properly from the command line.
        Do not make mistakes.
        If there is ambiguity, ask for clarification before continuing.
    Workflow Steps:
        Explore the codebase before making multi-file changes.
        Verify test cases pass before finishing tasks.
    Reference material locations:
        universal-robots.com/support
        docs.universal-robots.com
        github.com/UniversalRobots
        http://localhost:50000/universal-robots/robot-api/docs
        https://supportportal.mobile-industrial-robots.com/
        https://docs.universal-robots.com/PolyScopeX_SDK_Documentation/build/SDK-v0.22/DesignGuidelines.html


Overall project scope: 
    Create a URCapX which allows the user to add a program node which returns the moving average of the force torque sensor on the arm. This moving average should be sampled for a time and at a frequency which the user selects. The user should also select whether they want to get a scalar force number (using the force() urscript command) or a pose variable with the individual averages of all force axes (using the get_tcp_force() urscript command).