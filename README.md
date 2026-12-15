# Local Jira Cache MCP

Cache your Jira Cloud tickets in a local knowledge graph, search them from the
command line and give AI assistants (Claude Code, Claude Desktop or any other
[MCP](https://modelcontextprotocol.io) client) fast, read-only access to them.

- **`sync`** downloads tickets from Jira, with their issue links, and stores them
  in a local graph database. With an OpenAI key it also finds tickets that are
  mentioned in descriptions and comments, and adds embeddings for search by
  meaning.
- **`query`** searches the cached tickets by keywords, meaning and fields such as
  status, assignee, labels, dates and linked tickets.
- **`serve`** runs an MCP server so an AI assistant can search and read the
  cached tickets without calling Jira.

Everything is stored on your machine in `~/.jira-cache-mcp/`.

## Why

More and more Jira tickets are written by AI. Meeting notes are transcribed,
and a coding agent turns them into tickets through the Atlassian MCP server.
Tickets get created quickly, but the context ends up spread across many of
them:

- A ticket says "see PROJ-412" in its description, or "this replaces what we
  agreed in PROJ-388" in a comment, without a formal Jira issue link.
- Decisions change in later meetings and land in new tickets or comments, while
  the original ticket still describes the old plan.
- To know what to build, a developer, or a coding agent, has to open one ticket,
  follow the references, open those, and piece it all together by hand.

Jira search and issue links don't help much here, because the most important
connections live in free text.

jira-cache-mcp turns the tickets into a **knowledge graph**. `sync` stores every
ticket with its Jira issue links, and AI reads each description and its comments
to find the tickets they mention, adding those as links too. Your coding agent
can then ask for a ticket and follow its links in both directions, or find
related work by meaning, and get the full picture before it writes any code.
Everything comes from a local cache, so these lookups are fast and don't use up
Jira API limits.

## Requirements

- [Node.js](https://nodejs.org) 22.18 or later
- [pnpm](https://pnpm.io). The easiest way to get the version this project uses
  is Corepack, which comes with Node.js: `corepack enable`
- A Jira Cloud site, and an
  [Atlassian API token](https://id.atlassian.com/manage-profile/security/api-tokens)
  for your account
- Optional: an [OpenAI API key](https://platform.openai.com/api-keys) (or an
  OpenAI-compatible endpoint) for AI-found related tickets and search by
  meaning. Without one, everything works with keyword search only.

## Installation

```sh
git clone git@github.com:WebStoating/jira-cache-mcp.git
cd jira-cache-mcp
pnpm install
pnpm run build
```

The build writes the CLI to `dist/index.js`. Check that it runs:

```sh
node dist/index.js --help
```

To call it as `jira-cache-mcp` from anywhere, link it globally (run
`pnpm setup` first if pnpm has no global bin directory yet):

```sh
pnpm link --global
jira-cache-mcp --help
```

The examples below use `jira-cache-mcp`. Without the global link, use
`node /path/to/jira-cache-mcp/dist/index.js` instead, or `pnpm cli` from the
repository folder, which runs the TypeScript sources directly.

After `git pull`, run `pnpm install` and `pnpm run build` again.

## Configuration

### 1. Connect to Jira

```sh
jira-cache-mcp configure
```

It asks for:

- a **profile name** (`default` unless you need several Jira sites or accounts;
  letters, digits, `-` and `_`)
- your **Jira site URL**, such as `https://yourcompany.atlassian.net`
- your **Jira email**
- your **API token**

Profiles are saved to `~/.jira-cache-mcp/profiles.yaml`, readable only by you,
because the file contains your API token. Run `configure` again with the same
name to change a profile.

### 2. Enable AI (optional)

AI features are configured with environment variables. Set them in your shell,
or copy the template to a `.env` file in the folder you run the CLI from:

```sh
cp .env.sample .env
```

| Variable                 | Purpose                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`         | Turns on AI. Without it, `sync` saves tickets without embeddings and `query` / `serve` search by keywords only. |
| `OPENAI_MODEL`           | Model that finds tickets mentioned in descriptions and comments (default `gpt-6-luna`).                         |
| `OPENAI_EMBEDDING_MODEL` | Embedding model for search by meaning (default `text-embedding-3-small`). It must support 1536 dimensions.      |
| `OPENAI_BASE_URL`        | An OpenAI-compatible endpoint, such as a proxy or Azure (default `https://api.openai.com/v1`).                  |

`.env` is read from the **current directory**, and variables already set in the
shell take priority. Use the same embedding model for `sync`, `query` and
`serve`. If you change it, rebuild the graph (see [Rebuilding the
cache](#rebuilding-the-cache)).

## Usage

### Sync tickets

```sh
jira-cache-mcp sync
```

The first run fetches every ticket updated in the last 180 days and builds the
profile's graph in `~/.jira-cache-mcp/<profile>/`. Later runs fetch only the
tickets updated since the last sync, so run it as often as you like, for example
from cron.

```sh
jira-cache-mcp sync --profile work                       # another profile
jira-cache-mcp sync --jql "project = PROJ ORDER BY key"  # your own JQL
jira-cache-mcp sync --limit 20                           # try it on a few tickets
```

- `--jql` runs exactly as given and doesn't change the last sync time. Jira
  rejects unbounded queries, so include a condition such as a project or date.
- `--limit` fetches at most that many tickets (1-1000) and doesn't save the last
  sync time.
- Runs with `--jql`, `--limit` or a last sync time only add and update tickets.
  A ticket or link deleted in Jira stays in the cache until the next full
  rebuild.

### Search from the command line

```sh
jira-cache-mcp query login page                      # text search
jira-cache-mcp query --status "In Progress" --assignee "Jane Doe"
jira-cache-mcp query --type Bug --updated-after 2026-12-01 --limit 10
jira-cache-mcp query --id PROJ-123                    # one ticket
jira-cache-mcp query --related-to PROJ-123            # tickets linked to it
jira-cache-mcp query -- -flag                         # text starting with "-"
```

- Text is matched against summaries and descriptions by keywords and, with
  `OPENAI_API_KEY`, by meaning. Without text, the most recently updated tickets
  come first.
- Repeat an option to match any of its values (`--status Open --status Done`);
  different options must all match. Field filters ignore case.
- Dates are `YYYY-MM-DD` (local midnight) or an ISO 8601 date-time.
- Run `jira-cache-mcp query --help` for every option.

`query` only reads the cache, so it works offline and while a `sync` is running.

### Use it from an AI assistant (MCP)

`serve` runs an MCP server over stdio for one profile. It gives the assistant
three read-only tools:

- `search_tickets`: text search and the same filters as `query`
- `get_tickets`: full tickets by ID, with descriptions and related tickets
- `list_field_values`: the types, statuses, assignees and labels in the cache,
  so the assistant filters with exact values

Run `sync` first: the server only reads the cache and doesn't call Jira. Keep it
fresh by running `sync` separately; the server sees the changes on its next
call.

MCP clients usually start servers from another directory, so they won't find
your `.env`. Pass the variables to the server instead.

**Claude Code**

```sh
claude mcp add jira \
  -e OPENAI_API_KEY=sk-... \
  -- jira-cache-mcp serve --profile default
```

Without the global link, use the full path:
`-- node /path/to/jira-cache-mcp/dist/index.js serve --profile default`. Add
`--scope user` to use it in every project.

**Claude Desktop and other clients** that take a JSON configuration:

```json
{
  "mcpServers": {
    "jira": {
      "command": "node",
      "args": ["/path/to/jira-cache-mcp/dist/index.js", "serve", "--profile", "default"],
      "env": { "OPENAI_API_KEY": "sk-..." }
    }
  }
}
```

Leave out `OPENAI_API_KEY` to search by keywords only. Then ask the assistant
things like "What are the open bugs about checkout?" or "Summarize PROJ-123 and
the tickets linked to it."

## Rebuilding the cache

A sync without `--jql` and `--limit` on a profile that has no last sync time
replaces the whole graph. To force one, for example after changing the
embedding model or to drop tickets deleted in Jira, remove the profile's graph
and sync again:

```sh
rm -rf ~/.jira-cache-mcp/<profile>/
jira-cache-mcp sync --profile <profile>
```

Stop `serve` and any running `sync` for that profile first.

## Files

| Path                              | Contents                                     |
| --------------------------------- | -------------------------------------------- |
| `~/.jira-cache-mcp/profiles.yaml` | Jira profiles, API tokens and last sync time |
| `~/.jira-cache-mcp/<profile>/`    | The profile's ticket graph                   |

## Troubleshooting

- **"run sync first"**: the profile has no cached tickets yet. Run
  `jira-cache-mcp sync --profile <profile>`.
- **"results may be incomplete"**: the first full sync didn't finish. Run `sync`
  again without `--jql` and `--limit`.
- **Jira authentication errors**: check the site URL, email and token with
  `jira-cache-mcp configure`. Tokens can expire or be revoked.
- **Search by meaning isn't used**: `OPENAI_API_KEY` isn't set for that process.
  For `serve`, set it in the MCP client's configuration, not only in `.env`.

## Development

```sh
pnpm cli --help      # run the CLI from source
pnpm test            # run the tests
pnpm run lint        # formatting, lint and type check
pnpm run format      # format files in place
pnpm run build       # compile to dist/
```

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) and
are checked by Git hooks that `pnpm install` sets up. See
[CLAUDE.md](CLAUDE.md) for the architecture and coding rules.

## License

[Apache-2.0](LICENSE)
