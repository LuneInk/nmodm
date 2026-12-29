//! Jobs expose a bounded state snapshot and accept replies only for their own
//! game, opaque token and current question. No UI callbacks while holding locks.
use crate::storage::{arg, strval};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

/// Only edits to the displayed metadata cross IPC. Source paths and Nexus
/// provenance stay in the running job, even while the user changes variants.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallDecision {
    pub name: String,
    pub version: String,
    pub variant: Option<String>,
    pub merge: bool,
    pub remember: bool,
    pub enable_revision: Option<String>,
    revision: String,
    dll_approval: Option<String>,
}
impl InstallDecision {
    fn check(&self, preview: &Value, refresh: bool) -> Result<()> {
        nmodm_vault::local::install_labels(&self.name, &self.version)?;
        ensure!(
            preview["revision"] == self.revision,
            "Preview expired / 安装预览已失效"
        );
        if refresh {
            ensure!(
                self.enable_revision.is_none()
                    && self.dll_approval.is_none()
                    && self.variant.as_ref().is_none_or(|v| {
                        preview["variants"]
                            .as_array()
                            .is_some_and(|list| list.iter().any(|item| item == v))
                    }),
                "Invalid preview choice / 请重新选择安装选项"
            );
            return Ok(());
        }
        ensure!(
            preview["name"] == self.name
                && preview["variant"].as_str() == self.variant.as_deref()
                && preview["chosen"] == true,
            "Refresh the preview first / 请先刷新安装预览"
        );
        if let Some(stamp) = &self.enable_revision {
            ensure!(
                preview["enableProfile"].is_string() && preview["enableRevision"] == *stamp,
                "Profile changed / 方案已变更，请重新确认"
            );
        }
        let can_load = self.enable_revision.is_some()
            || preview["replaces"] == true
            || preview["references"]
                .as_array()
                .is_some_and(|a| !a.is_empty());
        if can_load && preview["dlls"].as_array().is_some_and(|a| !a.is_empty()) {
            ensure!(
                self.dll_approval
                    .as_ref()
                    .is_some_and(|token| preview["dllApproval"] == *token),
                "Review all DLLs first / 请先确认所有 DLL 均可信"
            );
        }
        Ok(())
    }
}
type Reply = (usize, Option<InstallDecision>);
struct Progress {
    cancelled: bool,
    reply: Option<Reply>,
    serial: u64,
    view: Value,
}
pub struct Job {
    token: String,
    inner: Mutex<Progress>,
    changed: Condvar,
}
#[derive(Default)]
pub struct Jobs(Mutex<HashMap<String, Arc<Job>>>);
impl Jobs {
    pub fn run<T>(
        &self,
        id: &str,
        token: &str,
        action: impl FnOnce(&Job) -> Result<T>,
    ) -> Result<T> {
        ensure!(
            (8..=72).contains(&token.len())
                && token
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "Invalid task token"
        );
        let job = Arc::new(Job {
            token: token.into(),
            inner: Mutex::new(Progress {
                cancelled: false,
                reply: None,
                serial: 0,
                view: json!({"phase":"prepare","name":"","done":0,"total":0,"cancellable":true}),
            }),
            changed: Condvar::new(),
        });
        {
            let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
            ensure!(
                !guard.contains_key(id),
                "Game operation in progress / 任务执行中"
            );
            guard.insert(id.to_owned(), job.clone());
        }
        struct Release<'a>(&'a Jobs, &'a str);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                self.0
                    .0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(self.1);
            }
        }
        let _release = Release(self, id);
        action(&job)
    }
    pub fn busy(&self) -> bool {
        !self.0.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
    // A new document cannot possess the previous document's question tokens.
    // Wake abandoned prompts and stop preparations. A commit must finish.
    pub fn disconnect(&self) {
        let jobs: Vec<_> = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        for job in jobs {
            let mut state = job.inner.lock().unwrap_or_else(|e| e.into_inner());
            if state.view["cancellable"] == true {
                job.cancel(&mut state);
            }
        }
    }
    pub fn control(&self, id: &str, args: &[Value]) -> Result<Value> {
        let task = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned();
        let Some(task) = task.filter(|j| arg(args, 1) == &j.token) else {
            return Ok(Value::Null);
        };
        let mut state = task.inner.lock().unwrap_or_else(|e| e.into_inner());
        match strval(arg(args, 0))? {
            "cancel" if state.view["cancellable"] == true => {
                // A late answer from a previous dialog must not cancel the
                // next choice. Progress cancellation carries no question id.
                ensure!(
                    arg(args, 2).is_null() || state.view["question"]["id"] == *arg(args, 2),
                    "Expired choice"
                );
                task.cancel(&mut state)
            }
            "answer" => {
                let q = &state.view["question"];
                let index = usize::try_from(arg(args, 3).as_u64().context("Invalid answer")?)?;
                ensure!(
                    q["id"] == *arg(args, 2)
                        && q["choices"].as_array().is_some_and(|v| index < v.len())
                        && state.reply.is_none(),
                    "Expired choice"
                );
                let decision = if let Some(preview) = q.get("install") {
                    let edit: InstallDecision = serde_json::from_value(arg(args, 4).clone())
                        .context("Invalid install decision / 无效的安装选项")?;
                    edit.check(preview, index == 1)?;
                    Some(edit)
                } else {
                    ensure!(
                        arg(args, 4).is_null() || arg(args, 4) == false,
                        "Invalid answer"
                    );
                    None
                };
                state.reply = Some((index, decision));
                // The renderer uses this reply immediately. Do not expose a
                // duplicate clickable question until the next progress poll.
                state.view.as_object_mut().unwrap().remove("question");
                task.changed.notify_all();
            }
            "cancel" | "poll" => {}
            _ => bail!("Unknown task control"),
        }
        Ok(state.view.clone())
    }
}
impl Job {
    fn cancel(&self, state: &mut Progress) {
        state.cancelled = true;
        state.view["cancellable"] = json!(false);
        state.view.as_object_mut().unwrap().remove("question");
        self.changed.notify_all()
    }

    pub fn progress(&self, phase: &str, name: &str, done: u64, total: u64) -> Result<()> {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(!state.cancelled, "Cancelled / 已取消");
        state.view = json!({"phase":phase,"name":name,"done":done,"total":total,"cancellable":phase!="commit"});
        Ok(())
    }
    pub fn ask(
        &self,
        title: &str,
        detail: &str,
        choices: &[String],
        danger: bool,
    ) -> Result<usize> {
        ensure!((1..=200).contains(&choices.len()), "Invalid choices");
        self.prompt(json!({"title":title,"detail":detail,"choices":choices,"dangerous":danger}))
            .map(|(index, _)| index)
    }

    pub fn review(&self, preview: &Value) -> Result<(bool, InstallDecision)> {
        let danger = preview["replaces"] == true || preview["dllApproval"].is_string();
        let (index, decision) = self.prompt(json!({
            "title":"Mod","detail":preview["name"],"choices":["install","refresh"],
            "install":preview,"dangerous":danger
        }))?;
        Ok((index == 1, decision.context("Missing install decision")?))
    }

    fn prompt(&self, mut question: Value) -> Result<Reply> {
        let mut s = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(!s.cancelled, "Cancelled / 已取消");
        s.serial += 1;
        s.view["cancellable"] = json!(true);
        question["id"] = json!(s.serial);
        s.view["question"] = question;
        let start = Instant::now();
        let timeout = Duration::from_secs(600);
        while !s.cancelled && s.reply.is_none() {
            let (guard, wait) = self
                .changed
                .wait_timeout(s, timeout.saturating_sub(start.elapsed()))
                .unwrap_or_else(|e| e.into_inner());
            s = guard;
            if wait.timed_out() {
                s.cancelled = true
            }
        }
        s.view.as_object_mut().unwrap().remove("question");
        ensure!(!s.cancelled, "Cancelled / 已取消");
        s.reply.take().context("No response")
    }
    pub fn confirm(&self, title: &str, detail: &str, danger: bool, en: bool) -> Result<()> {
        self.ask(
            title,
            detail,
            &[if en {
                "Continue".into()
            } else {
                "确认".into()
            }],
            danger,
        )?;
        Ok(())
    }
}
