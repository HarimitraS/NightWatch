# NightWatch 🌙

**An overnight code-quality assistant powered by Omega and Tirion.**

NightWatch coordinates a restartable workflow that identifies a SonarQube Cloud issue, asks Tirion to investigate and propose a targeted fix, validates the proposal, requests human approval, applies the approved patch in an isolated Git worktree, and runs configured validation checks.

NightWatch is designed around one important rule:

**AI proposes. Validation checks. A human approves. NightWatch never automatically merges or pushes changes.**

## Architecture

NightWatch uses the following components:

- **Omega Core:** Coordinates the workflow through event-driven stages.
- **SonarQube Cloud Client:** Retrieves an eligible issue from the configured project and branch.
- **Tirion Adapter:** Investigates the selected issue and returns a structured patch proposal.
- **Proposal Validator:** Checks that the proposal matches the selected finding and can be applied cleanly.
- **Human Approval:** Pauses the workflow until explicit human approval is received.
- **Git Worktree:** Keeps proposed changes isolated from the original repository.
- **Validation Runner:** Executes configured checks against the investigation worktree.
- **Persistence and Recovery:** Stores workflow events and checkpoints to support restart and recovery.

## Workflow

1. Run preflight checks.
2. Fetch an eligible SonarQube Cloud finding.
3. Select one finding.
4. Verify the configured investigation worktree.
5. Ask Tirion to investigate the issue.
6. Validate the proposed patch.
7. Pause for human approval.
8. Apply the approved patch in the investigation worktree.
9. Verify the applied patch.
10. Run configured validation commands.
11. Record the final workflow outcome.

If no eligible finding or justified change is available, NightWatch can record a no-action outcome instead of forcing a code modification.

## Technology Stack

- Node.js 22.18+
- JavaScript (ES Modules)
- Omega Core 1.7.0
- Omega Memory 1.7.0
- SonarQube Cloud
- Git
- Tirion

## Project Structure

```text
NightWatch/
├── config/
│   └── nightwatch.config.json
├── data/
├── reports/
├── runs/
├── scripts/
│   └── nightwatch.mjs
├── src/
│   ├── adapters/
│   │   └── tirion.js
│   ├── persistence/
│   │   ├── checkpoint-store.js
│   │   ├── event-log.js
│   │   ├── recovery.js
│   │   └── index.js
│   ├── sonarqube/
│   │   ├── client.js
│   │   └── index.js
│   ├── workflow/
│   │   ├── orchestrator.js
│   │   ├── single-run-workflow.js
│   │   └── index.js
│   └── preflight.js
├── test/
├── package.json
└── package-lock.json
```

## Setup

### Requirements

- Node.js 22.18 or later
- Git
- Access to a SonarQube Cloud project
- Tirion installed and configured
- Omega dependencies

### Installation

Clone the repository:

```bash
git clone https://github.com/HarimitraS/NightWatch.git
cd NightWatch
```

Install dependencies:

```bash
npm install
```

### Configuration

Edit:

```text
config/nightwatch.config.json
```

Configure the repository path, target branch, SonarQube organization, project key, branch, investigation worktree, and validation commands.

Set the SonarQube token as an environment variable:

```powershell
$env:SONARQUBE_TOKEN = "YOUR_TOKEN"
```

Do not commit credentials or tokens to the repository.

## Running NightWatch

Start a workflow:

```bash
npm run nightwatch:run
```

Resume a workflow:

```bash
npm run nightwatch:resume
```

The CLI also supports explicit run and resume operations. Consult the CLI implementation for the available arguments and approval options.

## Testing

Run the complete automated test suite:

```bash
npm test
```

Run persistence tests separately:

```bash
npm run test:persistence
```

The test suite covers workflow behavior, persistence, recovery, SonarQube integration, Tirion proposal handling, validation, and orchestration.

## Safety and Human Oversight

NightWatch follows these safety boundaries:

- The original repository must pass preflight checks.
- Investigation changes are isolated in a Git worktree.
- Tirion proposals must match the selected finding.
- Git validates the proposed patch before application.
- Explicit human approval is required before applying a fix.
- The applied patch is verified.
- Configured validation commands must pass for a successful outcome.
- NightWatch does not automatically merge or push changes.

## Current Implementation and Limitations

The current implementation demonstrates a real SonarQube finding investigation, a Tirion-generated patch proposal, explicit human approval, patch application in an isolated worktree, and successful configured validation.

The following capabilities remain separate verification or completion tasks:

- Runtime checkpoint loading needs further end-to-end verification.
- A genuine six-hour autonomous execution log must be produced and verified.
- A live process-interruption demonstration remains to be recorded.
- A persistent standalone morning-report artifact is not yet implemented.
- SonarQube Cloud Quality Gate status on the default branch must be independently verified.

NightWatch is a human-supervised code-quality workflow, not an autonomous code-merging system.

## Project

**GitHub:** https://github.com/HarimitraS/NightWatch

**SonarQube Cloud project:** https://sonarcloud.io/project/overview?id=HarimitraS_Corpus_Callosum

Built for the WeMakeDevs Night Shift Hackathon.
