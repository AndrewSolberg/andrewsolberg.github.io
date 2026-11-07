# Andrew Solberg

Personal GitHub Website

[book database](library_semantic_search.html)

Library Search keeps its catalog, summaries, and embeddings on your device. Each book has one concise, neutral search summary and one similarity score. Original descriptions, contents, bibliography, subjects, index, and full text remain source material; they no longer receive separate embeddings or weighted scores.

Substantive published descriptions are preferred as evidence. Verified ISBN descriptions can be retrieved from Open Library and Google Books, with publisher descriptions currently supported directly for MIT Press. Goodreads scraping is not used. Every prepared summary passes through the local model, including short existing descriptions. It rewrites these into neutral concise prose, or synthesizes a summary from collected book evidence when a suitable description is unavailable. Sparse evidence leaves a book unranked. Each summary retains its source links, local model name and generation-call count, and a **condensed** or **synthesized** label. This is evidence-based assistance, not verification of every generated claim; inspect a sample before indexing the whole catalog.

Install [Ollama for Windows](https://ollama.com/download/windows), then download a local text model in a terminal, for example:

```text
ollama pull qwen3:4b
```

That model download is about 2.5 GB. Keep Ollama running and start **Start Library Search.cmd**. In the app, click **Refresh models**, select the installed model, and choose **Build book index**. No model is installed automatically. Generation connects only to Ollama on `127.0.0.1:11434`; cloud models are rejected. To disable Ollama's cloud features globally as well, set `OLLAMA_NO_CLOUD=1` before starting Ollama.

The default batch is 40 books. Completed current summaries and vectors are reused on subsequent batches. Previously copied descriptions and summaries created before the generation fix are automatically eligible for a local rewrite, together with failures from the older pipeline. Their old scores remain usable until a replacement succeeds. **Pause** cancels local generation and keeps completed work. **Rebuild this summary** refreshes a selected book. Source changes invalidate that book's index. Unchanged failed books are skipped on continuation so they do not block later books; **Retry failed books** revisits them. A failed refresh preserves a previously valid summary.

Long source material is divided into bounded sections and condensed before composing the whole-book summary. Very long texts use representative excerpts spread across the document and show a sampling notice. Generation has a separate output budget from E5's 480-token embedding input limit. Qwen3's prompt-level non-thinking switch avoids spending that budget on reasoning; unfinished responses get an automatic retry and are never accepted as summaries. Context, memory, connection, output-limit, and embedding failures have separate codes. Expand **All book preparation results** to inspect every attempt or **Copy preparation report** to share the diagnostics without book text or vectors. Progress counts attempted books independently of successful embeddings.

After updating this code, stop the old helper terminal with Ctrl+C and reopen **Start Library Search.cmd**. Reload the same localhost address, click **Refresh models**, and use **Rewrite existing summaries** to revisit the older batch. The app checks the helper's generation version and warns if its terminal still contains the old code. Reloading the HTML alone does not restart that server process.

E5 small v2 runs locally in the browser and produces normalized 384-dimensional vectors. The complete passage, including book title and prefix, is checked by the actual tokenizer and capped at 480 tokens. Oversized summaries are condensed again, never split into averaged passage vectors. Queries use the same embedding model. The score is a single dot product; relative display rescales scores across books in the catalog. Existing field vectors remain in older book backups for compatibility but are not used for ranking.

**Export data** opens a dialog with two choices. **Create full backup** prepares a complete JSON backup in pieces so a large catalog does not require one enormous JSON string. Click its visible download link, or **Save as** when your browser supports it. Export errors appear in the dialog.

For checking database coverage, choose **Create source report**, or use **Export source report** inside the ISBN-results dialog. It contains the latest ISBN run’s per-source match, miss, and error counts, without book text or embeddings. Download `library_search_source_report.json`, or use **Copy source summary** and paste it into the chat. If clipboard access is blocked, the summary is selected for manual copying with Ctrl+C. The source report is an audit file and cannot restore the library. Do not start another ISBN lookup before exporting the report you want to audit. Modal dialogs block the toolbar behind them, so use the in-dialog export action or close the dialog before using the toolbar.

Expand a book's chapter dropdown to read chapter titles, authors, and page information. PDF outlines, contents, and repository chapter metadata can populate this list; **Add chapter** also supports manual metadata entry. Chapters have no generated summaries, embeddings, independent search entries, plot points, or score-export rows. Loading an older catalog removes chapter vectors while retaining chapter metadata. Previously imported chapter text is retained only as archival source material in backups, excluded from generation and search.

Choose additional ISBN sources in **Add PDF / metadata**. Public options include Library of Congress, HathiTrust, Crossref, BnF, and Internet Archive; Open Library runs as part of ISBN import. Google Books, DPLA, and Europeana use API keys; WorldCat uses an institutional OAuth access token. Credentials last only for the current page session and are excluded from exports. Repository coverage and browser cross-origin access vary; failures are reported per source while successful lookups are retained.

Enabled sources run in parallel, and their results appear as each source finishes. Each provider keeps its own queue with one active HTTP request and at least 1.1 seconds between request starts. Bulk lookup works on up to three ISBNs while Open Library fetches a batch concurrently. Fields merge in a fixed source order after each ISBN finishes, so the fastest reply does not change which metadata is selected. During single-book lookup, incoming text is available to inspect; editing and applying are enabled when lookup finishes or is stopped. **Stop** cancels active and queued requests, keeps completed metadata, and marks partial ISBN reports as incomplete.

For database access through the local helper, open **Start Library Search.cmd** on Windows, or run:

```text
node library_search_server.cjs
```

Use the app at **http://127.0.0.1:8765/library_semantic_search.html** and keep the helper running. It relays supported metadata requests from your computer, avoiding the cross-origin restrictions that affect direct browser lookups. The helper listens only on the local computer, serves only this app, and does not store API credentials. It requires Node.js 20 or newer and no additional packages. A basic static server does not provide this relay.

Browser storage is separate for each website address. Before moving from the hosted site or a saved HTML copy, select **Export data**, then import that JSON backup in the local app. Your original browser catalog remains available at its original address.

Lookup results distinguish **Matched**, **No edition match**, and **Could not query**. An edition miss is normal for repositories with limited coverage. API errors and blocked requests are reported separately instead of being counted as misses.

The completed 739-ISBN source audit on November 6, 2026 returned zero matches and 739 HTTP 403 errors each for OAPEN and DOAB. Both have been removed from future lookups and the helper allowlist. The six sources that returned matches remain: Open Library (720), Library of Congress (493), Internet Archive (339), Crossref (162), BnF (143), and HathiTrust (89). Their imported book metadata and historical source reports remain available. Optional credential-based sources remain available because they were not queried in this audit.

Run regression checks with Node.js 20 or newer:

```text
node --test tests/library_semantic_search.test.cjs
node --test tests/library_search_server.test.cjs
node --test tests/library_search_export.test.cjs
node --test tests/library_search_parallel.test.cjs
node --test tests/library_search_summary_core.test.cjs tests/library_search_summary_pipeline.test.cjs tests/library_search_summary_server.test.cjs tests/library_search_summary_embedding.test.cjs tests/library_search_summary_ui.test.cjs
```

XML and interface checks use the bundled runtime in the `local-web-testing` Codex skill. Set `LIBRARY_TEST_SKILL_DIR` if that skill is installed outside its default location. Those checks report a skip when the runtime is unavailable. They simulate browser behavior and do not verify graphical layout or live repository access.
