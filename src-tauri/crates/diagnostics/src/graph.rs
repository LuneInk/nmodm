use crate::{
    files,
    model::{label, Context, Issues, Item},
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    path::PathBuf,
};

pub struct Node<'a> {
    pub item: &'a Item,
    pub native: bool,
    pub path: Option<PathBuf>,
    pub title: String,
    pub stamp: Option<(u64, u128)>,
    status: &'static str,
    rank: Option<usize>,
}

impl Node<'_> {
    pub fn id(&self) -> &str {
        self.item.name(self.native)
    }
    pub fn kind(&self) -> &'static str {
        if self.native {
            "native"
        } else {
            "package"
        }
    }
    // The ME3 profile converter treats delayed YAFSML initializers as a
    // separate, last phase. This order also applies to resolved previews.
    fn phase(&self, ctx: &Context) -> u8 {
        if self.item.load_early == Some(true) {
            0
        } else if ctx.engine == "yafsml" && self.item.initializer_delay_ms.is_some() {
            2
        } else {
            1
        }
    }
}

#[derive(Serialize)]
pub struct Edge {
    pub from: usize,
    pub to: usize,
    pub optional: bool,
}

pub struct Plan<'a> {
    pub nodes: Vec<Node<'a>>,
    pub edges: Vec<Edge>,
    /// Game effective priority for packages, then load order of native DLLs.
    pub order: Vec<usize>,
    pub issues: Issues,
}

fn check_file(
    ctx: &Context,
    item: &Item,
    native: bool,
    issues: &mut Issues,
) -> (Option<PathBuf>, &'static str, Option<(u64, u128)>) {
    let title = label(item.name(native));
    let optional = item.optional_dll(native);
    let path = files::location(ctx, item, native);
    let checked = path.and_then(|path| files::inspect(&path).map(|meta| (path, meta)));
    let zip = ctx.engine == "yafsml"
        && !native
        && item.zip_root.is_some()
        && item.location(false).to_ascii_lowercase().ends_with(".zip");
    match checked {
        Ok((path, Some(meta)))
            if (native
                && meta.is_file()
                && meta.len() > 0
                && item.name(native).to_ascii_lowercase().ends_with(".dll"))
                || (!native && meta.is_dir() && item.zip_root.is_none())
                || (zip && meta.is_file()) =>
        {
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            (Some(path), "ok", Some((meta.len(), modified)))
        }
        Ok((_, None)) if optional => {
            issues.warn(
                "optional-missing",
                "mods",
                format!("可选 DLL「{title}」缺失，将跳过。"),
                format!("Optional DLL “{title}” is missing and will be skipped."),
            );
            (None, "missing", None)
        }
        Ok((_, None)) => {
            issues.error(
                "missing",
                "mods",
                format!("找不到「{title}」。请重新绑定路径或停用该项。"),
                format!("“{title}” is missing. Relink or disable it."),
            );
            (None, "missing", None)
        }
        Ok(_) => {
            issues.error("wrong-kind","mods",format!("「{title}」的类型不正确。资源应选文件夹，DLL 应选 .dll 文件。"),format!("Wrong type for “{title}”. Choose a folder for assets or a .dll file for a plugin."));
            (None, "invalid", None)
        }
        Err(_) => {
            issues.error("unsafe-path","mods",format!("无法安全读取「{title}」。请选择本地普通文件或目录，避开网络路径和联接。"),format!("“{title}” cannot be read safely. Select a local file or directory without links or junctions."));
            (None, "invalid", None)
        }
    }
}

impl<'a> Plan<'a> {
    pub fn build(ctx: &'a Context) -> Self {
        let mut plan = Self {
            nodes: vec![],
            edges: vec![],
            order: vec![],
            issues: Issues::default(),
        };
        if ctx.opaque_pack() {
            return plan;
        }
        for (native, items) in ctx.sections() {
            plan.section(ctx, native, items);
        }
        // ME3 0.14 can reorder two branches of a shared dependency in its
        // final heap merge. Check actual ranks, including the early-DLL split.
        // Do not silently report the topological order for an unchanged file.
        if ctx.engine == "me3" || ctx.order_resolved == Some(true) {
            let engine = if ctx.engine == "me3" { "ME3" } else { "YAFSML" };
            for edge in &plan.edges {
                let (prior, later) = (&plan.nodes[edge.from], &plan.nodes[edge.to]);
                if prior.rank.zip(later.rank).is_some_and(|(a, b)| a >= b) {
                    let (a, b) = (&prior.title, &later.title);
                    plan.issues.error(
                        "engine-order-violation",
                        "mods",
                        format!("{engine} 实际先加载「{b}」，但依赖规则要求先加载「{a}」。请在 Mod 管理中调整加载顺序后重新检查。"),
                        format!("{engine} loads “{b}” before its prerequisite “{a}”. Adjust the load order in Mods and check again."),
                    );
                    plan.nodes[edge.from].status = "invalid";
                    plan.nodes[edge.to].status = "invalid";
                }
            }
        }
        plan
    }

    fn section(&mut self, ctx: &'a Context, native: bool, items: &'a [Item]) {
        let start = self.nodes.len();
        let order_start = self.order.len();
        let errors_at_start = self.issues.errors;
        let mut ids = HashMap::<String, usize>::new();
        let mut disabled = HashSet::new();
        let mut paths = HashSet::new();
        for item in items {
            let id = item.name(native).to_lowercase();
            if !item.enabled {
                disabled.insert(item.name(native));
                continue;
            }
            let index = self.nodes.len();
            let title = label(item.name(native));
            let (path, mut status, stamp) = check_file(ctx, item, native, &mut self.issues);
            if (path.is_some() || !item.optional_dll(native)) && ids.insert(id, index).is_some() {
                self.issues.error(
                    "duplicate",
                    "mods",
                    format!("有重名的启用项「{title}」。请停用其一或为资源改名。"),
                    format!(
                        "Duplicate enabled item “{title}”. Disable a copy or rename the package."
                    ),
                );
                status = "invalid";
            } else if path.as_ref().is_some_and(|p| !paths.insert(files::key(p))) {
                self.issues.warn(
                    "duplicate-source",
                    "mods",
                    format!("「{title}」和其他启用项使用同一路径。"),
                    format!("“{title}” points to an already enabled item."),
                );
            }
            self.nodes.push(Node {
                item,
                native,
                title,
                path,
                status,
                rank: None,
                stamp,
            });
        }

        let end = self.nodes.len();
        let mut rules = BTreeMap::<(usize, usize), bool>::new();
        for idx in start..end {
            let source = &self.nodes[idx];
            if source.path.is_none() && source.item.optional_dll(native) {
                continue;
            }
            for (dep, after) in source.item.dependencies() {
                let key = dep.id.to_lowercase();
                if let Some(&other) = ids.get(&key) {
                    // Duplicate IDs are case-insensitive in the host, but rule
                    // targets in ME3 v1 are exact for both profile converters.
                    if self.nodes[other].id() != dep.id {
                        if !dep.optional {
                            let target = &self.nodes[other].title;
                            let title = &source.title;
                            self.issues.error("dependency-case","mods",format!("「{title}」引用「{target}」时标识的大小写不一致。请重新选择依赖。"),format!("“{title}” uses the wrong ID capitalization for “{target}”. Select the dependency again."));
                        }
                        continue;
                    }
                    let edge = if after { (other, idx) } else { (idx, other) };
                    rules
                        .entry(edge)
                        .and_modify(|optional| *optional &= dep.optional)
                        .or_insert(dep.optional);
                } else if !dep.optional {
                    let target = label(&dep.id);
                    let title = &source.title;
                    if disabled.contains(dep.id.as_str()) && ctx.profile_id == "default" {
                        // Default profiles omit references to explicitly disabled targets at export.
                        self.issues.warn("disabled-reference","mods",format!("「{title}」引用了已停用的「{target}」，此顺序规则不会生效。"),format!("“{title}” references disabled “{target}”. Its order rule will be omitted."));
                    } else {
                        self.issues.error(
                            "required-missing",
                            "mods",
                            format!("「{title}」需要「{target}」。请启用该项或修正加载规则。"),
                            format!(
                                "“{title}” requires “{target}”. Enable it or fix the load rule."
                            ),
                        );
                    }
                }
            }
        }

        // Stable topological order. Use a sorted frontier so unconstrained ties always
        // prefer profile order, including entries unlocked mid-pass.
        let mut next = vec![Vec::new(); end - start];
        let mut degree = vec![0usize; end - start];
        for ((from, to), optional) in rules {
            if native && self.nodes[from].phase(ctx) > self.nodes[to].phase(ctx) {
                let late = &self.nodes[from].title;
                let early = &self.nodes[to].title;
                self.issues.error("early-order","mods",format!("「{early}」的 DLL 加载时机早于「{late}」，但依赖要求在其之后。请检查加载时机和依赖。"),format!("“{early}” loads in an earlier DLL phase than “{late}” but must follow it. Check their timing and dependencies."));
            }
            self.edges.push(Edge { from, to, optional });
            next[from - start].push(to);
            degree[to - start] += 1;
        }
        let mut ready: BTreeSet<_> = (start..end).filter(|i| degree[i - start] == 0).collect();
        let mut rank = 0;
        while let Some(idx) = ready.pop_first() {
            if self.nodes[idx].path.is_some() {
                rank += 1;
                self.nodes[idx].rank = Some(rank);
                self.order.push(idx);
            }
            for &other in &next[idx - start] {
                degree[other - start] -= 1;
                if degree[other - start] == 0 {
                    ready.insert(other);
                }
            }
        }
        // Follow residual incoming edges to report an actual cycle, not its downstream nodes.
        if let Some(first) = degree.iter().position(|&d| d > 0) {
            let mut parents = vec![0usize; end - start];
            for edge in self
                .edges
                .iter()
                .filter(|edge| edge.from >= start && degree[edge.from - start] > 0)
            {
                parents[edge.to - start] = edge.from;
            }
            let mut walked = HashMap::new();
            let mut cycle = Vec::new();
            let mut p = first + start;
            while !walked.contains_key(&p) {
                walked.insert(p, cycle.len());
                cycle.push(p);
                p = parents[p - start];
            }
            let begin = walked[&p];
            cycle.push(p);
            let members = &cycle[begin..];
            for &j in members {
                self.nodes[j].status = "cycle";
            }
            let mut names = members
                .iter()
                .rev()
                .take(7)
                .map(|&j| self.nodes[j].title.as_str())
                .collect::<Vec<_>>()
                .join(" → ");
            if members.len() > 7 {
                names.push('…')
            }
            self.issues.error(
                "order-cycle",
                "mods",
                format!("加载规则形成循环（{names}）。请移除一条循环依赖。"),
                format!("Load order cycle ({names}). Remove a conflicting rule."),
            );
        } else if ctx.order_resolved == Some(true) || self.issues.errors == errors_at_start {
            if ctx.order_resolved == Some(true) {
                // Preserve the host's actual order even if another dependency
                // is missing. Plan::build verifies every rank against the graph.
                self.order[order_start..].sort_unstable();
            } else if ctx.engine == "me3" {
                // ME3 groups runs of dependent entries. Its tie-breaking policy
                // differs from a stable Kahn sort when a plain item intervenes.
                let indexes = (start..end)
                    .filter(|&i| self.nodes[i].path.is_some())
                    .collect::<Vec<_>>();
                let section = indexes.iter().map(|&i| &self.nodes[i]).collect::<Vec<_>>();
                let names = section
                    .iter()
                    .map(|n| n.id().to_owned())
                    .collect::<Vec<_>>();
                let rules = |is_after: bool| {
                    section
                        .iter()
                        .map(|n| {
                            n.item
                                .dependencies()
                                .filter(|&(_, after)| after == is_after)
                                .filter_map(|(d, _)| {
                                    let key = d.id.to_lowercase();
                                    (ids.contains_key(&key) || d.optional)
                                        .then(|| (d.id.clone(), d.optional))
                                })
                                .collect::<Vec<_>>()
                        })
                        .collect::<Vec<_>>()
                };
                match crate::me3_order(&names, &rules(true), &rules(false)) {
                    Ok(sequence) => {
                        self.order.truncate(order_start);
                        self.order.extend(sequence.into_iter().map(|i| indexes[i]));
                        if native {
                            self.order[order_start..]
                                .sort_by_key(|&idx| self.nodes[idx].phase(ctx));
                        }
                    }
                    Err(_) => self.issues.error(
                        "engine-order",
                        "mods",
                        "ME3 无法解析此组加载规则。",
                        "ME3 cannot resolve these load rules.",
                    ),
                }
            }
            for (i, &index) in self.order[order_start..].iter().enumerate() {
                self.nodes[index].rank = Some(i + 1);
            }
        }
    }

    pub fn graph(&self) -> Value {
        let nodes = self
            .nodes
            .iter()
            .enumerate()
            .map(|(index, n)| {
                json!({
                    "key":index, "title":n.title, "kind":n.kind(), "rank":n.rank, "status":n.status
                })
            })
            .collect::<Vec<_>>();
        json!({"nodes":nodes, "edges":self.edges})
    }
}
