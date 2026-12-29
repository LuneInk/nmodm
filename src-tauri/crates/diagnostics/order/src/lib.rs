//! Load order compatibility with ME3 v0.14.0. See docs/DIAGNOSTICS.md for the
//! upstream behavior exercised by these tests. File priority is last-wins.
use std::{
    cmp::Reverse,
    collections::{BTreeSet, BinaryHeap, HashMap, HashSet},
};

/// Describes the rule as declared, not just the normalized graph edge.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OrderIssue {
    pub item: usize,
    pub other: usize,
    pub after: bool,
    pub optional: bool,
}
impl OrderIssue {
    fn edge(self) -> (usize, usize) {
        if self.after {
            (self.other, self.item)
        } else {
            (self.item, self.other)
        }
    }
}

const INVALID: &str = "Invalid ME3 order input / ME3 排序数据无效";
const CYCLE: &str = "Circular ME3 dependency / ME3 加载规则形成循环";

struct Graph {
    seen: Vec<usize>,
    links: Vec<HashSet<usize>>,
    needed: Vec<usize>,
    next_key: usize,
    rules: Vec<OrderIssue>,
}

fn graph(
    ids: &[String],
    after: &[Vec<(String, bool)>],
    before: &[Vec<(String, bool)>],
) -> Result<Graph, String> {
    let count = ids.len();
    if count != before.len() || count != after.len() || count > 65536 {
        return Err(INVALID.into());
    }
    let mut positions = HashMap::new();
    for (i, name) in ids.iter().enumerate() {
        if name.is_empty() || positions.insert(name.as_str(), i).is_some() {
            return Err("Missing or duplicate ME3 ID / ME3 标识为空或重复".into());
        }
    }
    let mut seen = vec![usize::MAX; count];
    let mut links = vec![HashSet::new(); count];
    let mut needed = vec![0usize; count];
    let mut next_key = 0;
    let mut declared = Vec::new();
    let mut examined = 0usize;
    // The ready queue is keyed by the *first edge* to mention a node.
    for i in 0..count {
        for (rules, forward) in [(&after[i], false), (&before[i], true)] {
            for (name, optional) in rules {
                examined += 1;
                if examined > 524288 {
                    return Err(INVALID.into());
                }
                let Some(&other) = positions.get(name.as_str()) else {
                    if *optional {
                        continue;
                    }
                    return Err(format!(
                        "Missing ME3 dependency / 缺少 ME3 依赖：{}",
                        name.chars().take(80).collect::<String>()
                    ));
                };
                let rule = OrderIssue {
                    item: i,
                    other,
                    after: !forward,
                    optional: *optional,
                };
                declared.push(rule);
                let (a, b) = rule.edge();
                if links[a].insert(b) {
                    needed[b] += 1;
                    for j in [a, b] {
                        if seen[j] == usize::MAX {
                            seen[j] = next_key;
                            next_key += 1;
                        }
                    }
                }
            }
        }
    }
    Ok(Graph {
        seen,
        links,
        needed,
        next_key,
        rules: declared,
    })
}

/// Exactly reproduce the pinned loader's behavior, including its run-order quirk.
/// Validate the result before relying on it to execute a profile.
/// IDs are case-sensitive. Callers handle enablement and early DLL groups.
pub fn me3_order(
    ids: &[String],
    after: &[Vec<(String, bool)>],
    before: &[Vec<(String, bool)>],
) -> Result<Vec<usize>, String> {
    let count = ids.len();
    let Graph {
        seen,
        links,
        mut needed,
        next_key,
        ..
    } = graph(ids, after, before)?;
    let mut available: BTreeSet<_> = (0..count)
        .filter(|&i| seen[i] != usize::MAX && needed[i] == 0)
        .map(|i| (seen[i], i))
        .collect();
    let mut chains = Vec::<Vec<usize>>::new();
    let mut pending = BinaryHeap::new();
    let mut anchor = None;
    let mut active = Vec::new();
    let mut visited = 0;
    while let Some((_, i)) = available.pop_first() {
        visited += 1;
        active.push(i);
        if anchor.is_none() && after[i].is_empty() && before[i].is_empty() {
            anchor = Some(i);
        }
        for &dependent in &links[i] {
            needed[dependent] -= 1;
            if needed[dependent] == 0 {
                available.insert((seen[dependent], dependent));
            }
        }
        if links[i].is_empty() {
            // ME3 anchors a run to its first plain entry, or to the terminal item.
            pending.push(Reverse((anchor.take().unwrap_or(i), chains.len())));
            chains.push(std::mem::take(&mut active));
        }
    }
    if visited != next_key {
        return Err(CYCLE.into());
    }
    let mut result = Vec::with_capacity(count);
    for (i, &key) in seen.iter().enumerate() {
        if key != usize::MAX {
            continue;
        }
        if let Some(Reverse((position, index))) = pending.peek().copied() {
            if position < i {
                pending.pop();
                result.append(&mut chains[index]);
            }
        }
        result.push(i);
    }
    // Deliberately use backing heap order here. A sorted drain for the tail
    // reorders some independent chains compared with the pinned loader.
    for Reverse((_, index)) in pending {
        result.append(&mut chains[index]);
    }
    Ok(result)
}

/// Stable Kahn sort with input position as the tie-breaker. Use the resulting
/// sequence in a generated runtime copy with ordering rules removed, not as a
/// prediction of how ME3 will reorder the unchanged source file.
pub fn stable_order(
    ids: &[String],
    after: &[Vec<(String, bool)>],
    before: &[Vec<(String, bool)>],
) -> Result<Vec<usize>, String> {
    let Graph {
        links, mut needed, ..
    } = graph(ids, after, before)?;
    let mut ready = (0..ids.len())
        .filter(|&i| needed[i] == 0)
        .collect::<BTreeSet<_>>();
    let mut out = Vec::with_capacity(ids.len());
    while let Some(i) = ready.pop_first() {
        out.push(i);
        for &j in &links[i] {
            needed[j] -= 1;
            if needed[j] == 0 {
                ready.insert(j);
            }
        }
    }
    if out.len() != ids.len() {
        return Err(CYCLE.into());
    }
    Ok(out)
}

/// Validate a full permutation and report all unsatisfied explicit rules.
pub fn order_issues(
    ids: &[String],
    after: &[Vec<(String, bool)>],
    before: &[Vec<(String, bool)>],
    order: &[usize],
) -> Result<Vec<OrderIssue>, String> {
    if order.len() != ids.len() || order.len() > 65536 {
        return Err(INVALID.into());
    }
    let mut rank = vec![usize::MAX; order.len()];
    for (i, &index) in order.iter().enumerate() {
        if index >= rank.len() || rank[index] != usize::MAX {
            return Err(INVALID.into());
        }
        rank[index] = i;
    }
    let mut rules = graph(ids, after, before)?.rules;
    rules.retain(|rule| {
        let (from, to) = rule.edge();
        rank[from] >= rank[to]
    });
    Ok(rules)
}

pub fn me3_order_issues(
    ids: &[String],
    after: &[Vec<(String, bool)>],
    before: &[Vec<(String, bool)>],
) -> Result<Vec<OrderIssue>, String> {
    let actual = me3_order(ids, after, before)?;
    order_issues(ids, after, before, &actual)
}

pub fn validate_order(
    ids: &[String],
    after: &[Vec<(String, bool)>],
    before: &[Vec<(String, bool)>],
    order: &[usize],
) -> Result<(), String> {
    let issues = order_issues(ids, after, before, order)?;
    if issues.is_empty() {
        return Ok(());
    }
    let mut zh = Vec::new();
    let mut en = Vec::new();
    let label = |i: usize| {
        ids[i]
            .chars()
            .filter(|c| !c.is_control())
            .take(80)
            .collect::<String>()
    };
    for issue in issues.iter().take(16) {
        let (from, to) = issue.edge();
        let (a, b) = (label(from), label(to));
        let rule = if issue.after {
            "load_after"
        } else {
            "load_before"
        };
        en.push(format!("{rule} requires “{a}” before “{b}”"));
        zh.push(format!("{rule} 要求先加载「{a}」后加载「{b}」"));
    }
    if issues.len() > 16 {
        en.push(format!("{} more conflicts", issues.len() - 16));
        zh.push(format!("另有 {} 条冲突", issues.len() - 16));
    }
    Err(format!(
        "ME3 order conflict. {} / ME3 顺序冲突，{}",
        en.join(". "),
        zh.join("。")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(names: &[&str], edges: &[(usize, &str, bool, bool)]) -> Result<Vec<usize>, String> {
        let names = names.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let mut before = vec![vec![]; names.len()];
        let mut after = before.clone();
        for &(source, dest, is_before, optional) in edges {
            let list = if is_before { &mut before } else { &mut after };
            list[source].push((dest.to_string(), optional));
        }
        me3_order(&names, &after, &before)
    }
    #[test]
    fn shared_prerequisite_has_distinct_actual_and_stable_orders() {
        let ids = vec!["A".to_string(), "B".into(), "C".into()];
        let after = vec![vec![("C".into(), false)], vec![("C".into(), true)], vec![]];
        let before = vec![vec![]; 3];
        let actual = me3_order(&ids, &after, &before).unwrap();
        assert_eq!(actual, [1, 2, 0]);
        let issues = me3_order_issues(&ids, &after, &before).unwrap();
        assert_eq!(
            issues,
            vec![OrderIssue {
                item: 1,
                other: 2,
                after: true,
                optional: true
            }]
        );
        let message = validate_order(&ids, &after, &before, &actual).unwrap_err();
        assert!(message.contains("load_after") && message.contains("“C” before “B”"));
        let corrected = stable_order(&ids, &after, &before).unwrap();
        assert_eq!(corrected, [2, 0, 1]);
        validate_order(&ids, &after, &before, &corrected).unwrap();
        for bad in [vec![0, 1], vec![0, 2, 3], vec![0, 0, 2]] {
            assert!(validate_order(&ids, &after, &before, &bad).is_err());
        }
    }
    #[test]
    fn sorting_the_profile_once_is_not_enough_for_the_runtime_copy() {
        let ids = ["A", "B", "C", "D"].map(String::from);
        let after = vec![
            vec![],
            vec![],
            vec![("B".into(), false)],
            vec![("A".into(), false), ("B".into(), false)],
        ];
        let before = vec![vec![]; 4];
        let stable = stable_order(&ids, &after, &before).unwrap();
        assert_eq!(stable, [0, 1, 2, 3]);
        let actual = me3_order(&ids, &after, &before).unwrap();
        assert_eq!(actual, [0, 3, 1, 2]);
        let issues = order_issues(&ids, &after, &before, &actual).unwrap();
        assert_eq!(
            issues,
            vec![OrderIssue {
                item: 3,
                other: 1,
                after: true,
                optional: false
            }]
        );
        // A concrete copy must drop the declarative rules to avoid a second incompatible sort.
        let runtime = me3_order(&ids, &before, &before).unwrap();
        assert_eq!(runtime, stable);
        validate_order(&ids, &after, &before, &runtime).unwrap();
    }
    #[test]
    fn stable_order_validates_every_four_node_graph() {
        let ids = (0..4).map(|n| format!("node{n}")).collect::<Vec<_>>();
        let mut dags = 0;
        let mut incompatible = 0;
        for mask in 0..(1u32 << 12) {
            let mut before = vec![vec![]; 4];
            let mut after = vec![vec![]; 4];
            let mut bit = 0;
            for i in 0..4 {
                for j in 0..4 {
                    if i == j {
                        continue;
                    }
                    if mask & (1 << bit) != 0 {
                        if bit % 2 == 0 {
                            before[i].push((ids[j].clone(), false));
                        } else {
                            after[j].push((ids[i].clone(), false));
                        }
                    }
                    bit += 1;
                }
            }
            let stable = stable_order(&ids, &after, &before);
            let official = me3_order(&ids, &after, &before);
            assert_eq!(stable.is_ok(), official.is_ok());
            if let Ok(order) = stable {
                dags += 1;
                validate_order(&ids, &after, &before, &order).unwrap();
                if validate_order(&ids, &after, &before, &official.unwrap()).is_err() {
                    incompatible += 1;
                }
            }
        }
        assert_eq!(dags, 543);
        assert!(incompatible > 0);
    }
    #[test]
    fn plain_and_chained_entries() {
        let names = ["patch", "unrelated", "base", "tail"];
        assert_eq!(run(&names, &[]).unwrap(), vec![0, 1, 2, 3]);
        assert_eq!(
            run(&names, &[(0, "base", false, false)]).unwrap(),
            vec![1, 2, 0, 3]
        );
        // A generic stable topological sort would place unrelated before patch here.
        assert_eq!(
            run(&names, &[(2, "patch", false, false)]).unwrap(),
            vec![0, 2, 1, 3]
        );
    }
    #[test]
    fn dependency_runs_and_invalid_input() {
        let names = ["first", "last", "p1", "p2", "spare"];
        assert_eq!(
            run(
                &names,
                &[
                    (2, "last", true, false),
                    (3, "last", true, false),
                    (2, "last", true, false)
                ]
            )
            .unwrap(),
            vec![0, 2, 3, 1, 4]
        );
        assert!(run(&names, &[(0, "missing", false, true)]).is_ok());
        assert!(run(&names, &[(0, "missing", false, false)]).is_err());
        assert!(run(
            &names,
            &[(0, "last", false, false), (1, "first", false, false)]
        )
        .is_err());
        assert!(run(&["dup", "dup"], &[]).is_err());
        assert!(me3_order(&["one".into()], &[], &[]).is_err());
    }
}
