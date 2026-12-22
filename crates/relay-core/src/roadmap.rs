use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedWorkItem {
    pub temp_id: String,
    pub parent_temp_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub state: String,
    pub priority: Option<String>,
    pub labels: Vec<String>,
    pub sort_order: i64,
}

/// Parses a Markdown roadmap (`# Roadmap`, `## Phase`, `### Epic`, `- [ ]` / `- [x]` items)
/// matching `agent-relay work import` semantics.
pub fn parse_markdown_roadmap(markdown: &str) -> Vec<ParsedWorkItem> {
    let mut items: Vec<ParsedWorkItem> = Vec::new();
    let mut current_roadmap: Option<String> = None;
    let mut current_phase: Option<String> = None;
    let mut current_epic: Option<String> = None;
    let mut current_task: Option<String> = None;
    let mut last_idx: Option<usize> = None;
    let mut order: i64 = 0;

    for raw_line in markdown.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("Labels:") {
            if let Some(idx) = last_idx {
                items[idx].labels = rest
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Priority:") {
            if let Some(idx) = last_idx {
                items[idx].priority = Some(rest.trim().to_string());
            }
            continue;
        }

        if let Some(title) = trimmed.strip_prefix("# ") {
            let id = format!("rm-{order}");
            order += 1;
            items.push(ParsedWorkItem {
                temp_id: id.clone(),
                parent_temp_id: None,
                kind: "roadmap".into(),
                title: title.trim().into(),
                state: "open".into(),
                priority: None,
                labels: vec![],
                sort_order: order,
            });
            last_idx = Some(items.len() - 1);
            current_roadmap = Some(id);
            current_phase = None;
            current_epic = None;
            current_task = None;
        } else if let Some(title) = trimmed.strip_prefix("## ") {
            let id = format!("ph-{order}");
            order += 1;
            items.push(ParsedWorkItem {
                temp_id: id.clone(),
                parent_temp_id: current_roadmap.clone(),
                kind: "phase".into(),
                title: title.trim().into(),
                state: "open".into(),
                priority: None,
                labels: vec![],
                sort_order: order,
            });
            last_idx = Some(items.len() - 1);
            current_phase = Some(id);
            current_epic = None;
            current_task = None;
        } else if let Some(title) = trimmed.strip_prefix("### ") {
            let id = format!("ep-{order}");
            order += 1;
            items.push(ParsedWorkItem {
                temp_id: id.clone(),
                parent_temp_id: current_phase.clone().or_else(|| current_roadmap.clone()),
                kind: "epic".into(),
                title: title.trim().into(),
                state: "open".into(),
                priority: None,
                labels: vec![],
                sort_order: order,
            });
            last_idx = Some(items.len() - 1);
            current_epic = Some(id);
            current_task = None;
        } else if trimmed.starts_with("- [ ] ")
            || trimmed.starts_with("- [x] ")
            || trimmed.starts_with("- [X] ")
        {
            let indent = raw_line
                .chars()
                .take_while(|c| *c == ' ' || *c == '\t')
                .count();
            let done = trimmed.starts_with("- [x] ") || trimmed.starts_with("- [X] ");
            let title = trimmed[6..].trim().to_string();
            let id = format!("tk-{order}");
            order += 1;

            let (kind, parent) = if indent >= 2 && current_task.is_some() {
                ("todo", current_task.clone())
            } else {
                (
                    "task",
                    current_epic
                        .clone()
                        .or_else(|| current_phase.clone())
                        .or_else(|| current_roadmap.clone()),
                )
            };

            items.push(ParsedWorkItem {
                temp_id: id.clone(),
                parent_temp_id: parent,
                kind: kind.into(),
                title,
                state: if done { "done".into() } else { "open".into() },
                priority: None,
                labels: vec![],
                sort_order: order,
            });
            last_idx = Some(items.len() - 1);
            if kind == "task" {
                current_task = Some(id);
            }
        }
    }

    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hierarchy_and_checkboxes() {
        let md = "# My Roadmap\n## Phase 1\nLabels: rust, sqlite\nPriority: p0\n### Storage\n- [x] Build WAL\n  - [ ] Add vacuum\n";
        let parsed = parse_markdown_roadmap(md);
        assert_eq!(parsed.len(), 5);
        assert_eq!(parsed[1].labels, vec!["rust", "sqlite"]);
        assert_eq!(parsed[1].priority.as_deref(), Some("p0"));
        assert_eq!(parsed[3].state, "done");
        assert_eq!(parsed[4].kind, "todo");
        assert_eq!(
            parsed[4].parent_temp_id.as_deref(),
            Some(parsed[3].temp_id.as_str())
        );
    }
}
