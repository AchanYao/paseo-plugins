# Plugin map

Use the [README](../README.md#choose-a-plugin) for manifest requirements and Git sources, and the [operations reference](operations.md) for data paths, integrations, and recovery.

## Pick the review surface

- **Canvas** is for a live HTML draft and its point or region feedback. In an eligible Folio stage, exporting a draft creates an attachment; it does not open a formal review or choose a decision.
- **Folio** owns formal task stages, review briefs, attachment review, decisions, and receipts. Use Folio for a decision the workflow must record, including decisions on a Canvas export.
- **Visual Lens** is for reviewing code changes, diagrams, and tool activity. Attach code feedback to a conversation or carry a finding into Folio when it needs a formal decision.
- **Studio Review** is for browsing staged local media and kit files, then attaching material or generating a review card. It does not host the files or sign off a Folio stage.
- **Side Chat** is for exploring a question off the main thread. Review the selected takeaways, then attach them to the main composer or explicitly queue the package. A draft is not a formal review comment.

## All plugins

| Plugin | Use it for | It does not own | Works alongside |
| --- | --- | --- | --- |
| [canvas](../plugins/canvas/OVERVIEW.md) | Interactive drafts, annotations, and iterative patches | Formal Folio decisions or task transitions | Folio stores an exported draft as an attachment. |
| [folio](../plugins/folio/OVERVIEW.md) | Task lifecycle, formal review, and attachments | Live editing and patching of a draft's HTML | Canvas can supply a draft; Visual Lens and Studio Review can supply findings or material. |
| [visual-lens](../plugins/visual-lens/OVERVIEW.md) | Diffs, diagrams, tool summaries, and code feedback | Editing worktree files or accepting a formal review | Folio records formal decisions; the active conversation receives a chosen code feedback attachment. |
| [studio-review](../plugins/studio-review/OVERVIEW.md) | Inspecting local media and kits, attaching files, and preparing review cards | Hosting files, editing source media, or workflow approval | A separate preview server serves drop links; Folio handles formal review. |
| [chat-card](../plugins/chat-card/OVERVIEW.md) | Rendering selected conversation turns into shareable PNG pages | Posting them publicly or recording review decisions | Share an exported PNG explicitly; use a Folio attachment if it belongs in task review. |
| [side-chat](../plugins/side-chat/OVERVIEW.md) | Side questions, quote bookmarks, and optional composer handoff | Changing the main agent's instructions or sending the takeaway automatically | Prompt Roles supplies main-session templates; Side Chat prepares an optional takeaway. |
| [prompt-roles](../plugins/prompt-roles/OVERVIEW.md) | Reusable prompts, a cheat sheet, and a role bound to a session | Isolated Q&A or assignment of Folio workflow roles | Side Chat can keep a separate question off the main thread. |
| [search-workbench](../plugins/search-workbench/OVERVIEW.md) | Filter and reopen agents or workspaces, including archived results | Alert delivery or prioritizing which agent needs attention | Chief of Staff triages live attention; saved searches help locate past work. |
| [chief-of-staff](../plugins/chief-of-staff/OVERVIEW.md) | Fleet triage, subagent hierarchy, and Markdown briefings | Pushing notifications or searching by arbitrary filters | Bark Notify alerts you; Chief of Staff helps locate the agent that needs attention. |
| [bark-notify](../plugins/bark-notify/OVERVIEW.md) | Lifecycle notices via enabled channels | Acting on a permission request or summarizing fleet state | Open the source agent or use Chief of Staff to follow up. |
| [dsh](../plugins/dsh/OVERVIEW.md) | Running DSH as an ACP-backed Paseo provider | Installing DSH or defining review workflow | Select it as an agent provider; use the other tools for ordinary Paseo session workflows. |
