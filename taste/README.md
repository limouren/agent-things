# taste

Updates the global `AGENTS.md` from the corrections you give pi in your sessions. The judge commits and pushes changes only after the regression check accepts them.

## How it works

1. `run.sh mine` collects your new replies from the pi sessions on this machine. Each reply is stored with the agent message it answers. It adds them to a private data repository, then pulls the latest `AGENTS.md` into this checkout.
2. `run.sh judge` mines, then runs pi with `judge.md` on the replies that have not been judged. pi adds a principle only when you gave the same correction in 3 or more projects. The script checks the proposed text before it commits and pushes `AGENTS.md`, and logs each decision in the data repository.

The regression check builds and saves cases from the changed rules’ evidence replies, including the preceding agent message and your correction. It runs the touched cases (including earlier rule wordings) and all ordinary-work controls against both complete texts on the same model, with three samples per case; a case fails when at least half its samples fail. It refuses a passing-to-failing regression or a new target case that cannot first demonstrate failure on the old text and success on the new text. A refused change leaves `AGENTS.md` unchanged, becomes a private watch decision with an evaluation reference, and finishes the batch so later replies can be processed without human review. The judge reconsiders held proposals only when a later batch supplies fresh supporting corrections; model or infrastructure errors leave replies pending for retry. Cases are private in `state/eval-cases.jsonl`; model transcripts, grades, token counts, and estimated costs stay in `~/.local/state/agent-taste/eval-runs/`. These are simulated next-action checks, not executions of project tools.

To compare a prepared candidate without pulling, committing, pushing, or marking replies judged, run:

```sh
uv run taste/judge.py --repo ~/agent-taste --agent-things /path/to/scratch-checkout \
  --check-only /path/to/old-AGENTS.md
```

Use a private scratch copy of the data repository too if you do not want to save cases there. Start with `--samples 1 --case <case-id>` for a smoke check (IDs appear in `state/eval-cases.jsonl`), then omit those flags for the full check. `--model` selects the model for case creation, both texts, and grading; the default matches the judge. Run the gate’s offline checks with `PYTHONDONTWRITEBYTECODE=1 uv run python -m unittest discover -s taste -p 'test_*.py'`.

The data repository holds:

- `inbox/<host>/<month>.jsonl`: replies from each machine
- `cursor/<host>.json`: the time up to which each machine was mined
- `decisions.jsonl`: each principle that the judge added, revised, merged or watched, including proposals held by evaluation
- `state/judged.txt`: the IDs of judged replies
- `state/eval-cases.jsonl`: frozen, evidence-linked regression cases and controls

Keep the data repository private. The replies contain code and project details.

The pipeline can accept or hold proposals without a review queue. Nondiagnostic cases cause abstention, not approval or a blocked batch; they are not reused as qualified regression cases for unrelated later proposals. If the public remote advances after evaluation, the push stops instead of rebasing the tested text.

## Setup

1. Clone the private data repository to `~/agent-taste`, or set `TASTE_REPO`.
2. Set `TASTE_HOST` to a short, unique name for each machine.
3. Run `run.sh mine` on a schedule on each machine, and run `run.sh judge` on a schedule on one machine.

To include earlier sessions on the first run, call `mine.py` once with `--since <ISO timestamp>`.

To remove a principle, delete it from `AGENTS.md`. The judge treats a removed principle as rejected and does not add it again.
