# Documentation and Team Reflection Instructions

As part of the final project submission, each group must provide a clear README.md in the root of the GitHub repository. You may also include additional documentation files linked from the README.  Please write it for a technical audience, such as a new developer joining your team.  Make sure that your documentation can be pulled by the "Project GitHub" tab in the grading website.

## Required README sections

### 1\. Project Overview

Briefly describe what your system does. Include:

- The main purpose of your virtual PBX service
- The major components of your system
- How phones, the softphone, SIP proxies, media servers, the website and API, databases, and the course services (DID provider, PSTN vendors, payment gateway) interact

A diagram is encouraged but not required.

### 2\. Running the System

Explain how a new developer can run your system. Include:

- Required dependencies
- Environment variables or configuration files
- Build and deployment steps
- How to start, stop, and test the system
- Any assumptions about cloud resources or services

### 3\. Scaling and Load Handling

Describe how you made your system respond to increasing load. Include:

- The main bottlenecks you identified
- The evidence you used to identify them, such as logs, metrics, failed tests, latency, throughput, CPU, memory, database behavior, or queue behavior
- The changes you made to support higher throughput
- Why those changes helped
- Any tradeoffs or limitations that remain
- How the parts of the problem affect each other, for example how media processing, call signaling, CDR writes, billing, and search compete for resources or depend on each other

This section should show that you analyzed a complex computing problem, not just that you changed code.

### 4\. Design Decisions

Explain the most important technical decisions your group made. For example:

- Data storage choices
- Caching/Queuing strategy
- Load balancing strategy
- Concurrency model
- Call routing and media handling (proxies, media servers, codec conversion)
- CDR, rating, and billing design
- Payment processing
- Fault tolerance or retry behavior
- API design
- Security or authentication choices

For each major decision, briefly explain the reason for the choice.

### 5\. Developer Guide

Include enough information for a new team member to become productive. This may be in the README or linked from it. Include:

- Repository structure
- Important files and directories
- How to add or modify a feature
- How to run tests
- How to debug common problems
- Known issues or future improvements

### 6\. Team Process and Contributions

Include a short team reflection. This may be a section in the README or a linked file such as TEAM.md.

Describe the goals the team set for itself and how they were set.

For each team member, include:

- Main responsibilities
- Major contributions
- Tasks completed
- Any leadership or coordination roles
- How the team communicated and divided work

Also describe how the team tracked progress and handled deadlines. Since the project has a single final deadline, list the internal milestones your team set, with each one's target date and the date it was actually completed.

## Optional supporting files

You may link from the README to additional files, such as:

- ARCHITECTURE.md
- DEPLOYMENT.md
- SCALING.md
- TESTING.md
- TEAM.md
- API documentation
- Diagrams or screenshots
- Performance results

## Grading focus

Your documentation will be evaluated on:

- Whether your analysis of the scaling problem is complete and technically correct
- Whether the document is well organized and easy to follow
- Whether the technical content is accurate, complete, and useful
- Whether the team reflection clearly shows goals, communication, individual responsibilities, and timely completion of work

Good documentation does not need to be long. It should be clear, specific, and useful. Avoid vague statements such as “we optimized the server.” Instead, explain what was changed, why it was changed, and what effect it had.
