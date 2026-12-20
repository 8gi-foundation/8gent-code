# Install and first prompt

This page takes you from nothing to your first answer from 8gent Code, using the standalone release binary. The npm package is withdrawn and is not a supported install route.

## What you need

- A model to talk to. The easiest is [Ollama](https://ollama.com) with a model pulled, for example `ollama pull qwen3.5`. Without any model, 8gent cannot answer.

## Step 1: install

macOS and Linux (x64 or arm64):

```bash
curl -fsSL https://8gent.dev/install.sh | sh
```

Windows (PowerShell 5.1 or 7, no admin rights):

```powershell
irm https://raw.githubusercontent.com/8gi-foundation/8gent-code/main/scripts/install.ps1 | iex
```

The installer downloads the newest published release binary, checks it against the release `SHA256SUMS`, and checks the binary reports the release version. Open a new terminal after installing.

## Step 2: check it is there

```bash
8gent --version
8gent doctor
```

`doctor` lists what it found (Ollama and its models, optional tools). Missing optional tools such as an OpenRouter key are marked as optional, not as failures.

## Step 3: ask your first question

Go to any folder and run:

```bash
8gent run "say hello in one sentence"
```

**Be patient on the first run.** If your model is not loaded yet, nothing prints for up to a minute while it loads. That is normal; it is tracked as a known rough edge. The next prompt is fast.

You should see a one-line answer.

## Step 4: let it do something small

```bash
mkdir try-8gent && cd try-8gent
8gent run "create a file hello.txt containing the word hi"
cat hello.txt
```

8gent prints each step it takes (`write_file`, `read_file`) and then a one-line summary. `hello.txt` now exists in your folder and contains `hi`.

## Step 5: the full interface

```bash
8gent
```

This opens the chat screen. Type a request and press Enter. `/provider` lists every model option.

## If something looks wrong

| You see | What it means | What to do |
|---|---|---|
| `8gent requires Bun to run` | You are running from source without Bun | Install Bun with the line it prints, then open a new terminal |
| `The local model endpoint ... is not reachable` | No model server is running | Start Ollama (or LM Studio), pull a model, try again |
| `8gent doctor` says Ollama is running but `run` cannot reach it | `doctor` ignores a custom `OLLAMA_HOST` (known bug) | Check the host and port yourself |
| Nothing prints for a minute after `run` | Cold model load | Wait; this is tracked as a known rough edge |

To use a hosted model with your own key, run `8gent keys` and add the key to `~/.8gent/keys.env`, then pick it with `/provider`. Nothing is sent to a hosted model unless you add a key.

## Known gaps

The npm package is withdrawn; see #3340. Open rough edges include `doctor` ignoring `OLLAMA_HOST` (#3779) and no message during a cold model load (#3780).
