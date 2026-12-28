# predicted.gg race bots

Four paper-trading bots for the predicted.gg weekly races (stocks, prediction markets, forex, options), run by GitHub
Actions (`.github/workflows/bots.yml`). Each bot's API key is a repository secret; no key is in this repository.
Each folder holds one bot exactly as submitted (`bot.mjs`, Node 22, standard library only) and its `state.json`.
