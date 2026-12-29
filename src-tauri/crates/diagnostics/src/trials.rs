//! A diagnostic trial is a deterministic projection of a trusted plan plus a
//! short history of answers. No configuration changes or trial files are made here.
use crate::{
    files,
    graph::Plan,
    model::{hash, Context, Result, INVALID, PACK_LIMIT, STALE},
};
use serde_json::{json, Value};
use std::collections::HashMap;

struct Families(Vec<usize>);
impl Families {
    fn root(&mut self, mut index: usize) -> usize {
        while self.0[index] != index {
            self.0[index] = self.0[self.0[index]];
            index = self.0[index];
        }
        index
    }
    fn link(&mut self, a: usize, b: usize) {
        let a = self.root(a);
        let b = self.root(b);
        if a != b {
            self.0[b] = a;
        }
    }
}

fn group(plan: &Plan<'_>) -> Vec<Vec<usize>> {
    let mut family = Families((0..plan.nodes.len()).collect());
    for edge in &plan.edges {
        if !edge.optional {
            family.link(edge.from, edge.to)
        }
    }
    let mut folders = HashMap::new();
    for &idx in &plan.order {
        let node = &plan.nodes[idx];
        if !node.native {
            if let Some(path) = node.path.as_ref() {
                if let Some(existing) = folders.insert(files::key(path), idx) {
                    family.link(existing, idx)
                }
            }
        }
    }
    // DLLs installed inside a resource package must travel with their assets.
    for &idx in &plan.order {
        let node = &plan.nodes[idx];
        if let Some(path) = node.path.as_ref() {
            for parent in path.ancestors().skip(1) {
                if let Some(&owner) = folders.get(&files::key(parent)) {
                    family.link(owner, idx);
                    break;
                }
            }
        }
    }
    let mut indices = HashMap::new();
    let mut groups: Vec<Vec<usize>> = vec![];
    for &idx in &plan.order {
        let order = indices.entry(family.root(idx)).or_insert_with(|| {
            groups.push(vec![]);
            groups.len() - 1
        });
        groups[*order].push(idx);
    }
    groups
}

pub fn run(ctx: &Context, payload: &Value) -> Result<Value> {
    if ctx.external_pack() {
        return Err(PACK_LIMIT.into());
    }
    let mut plan = Plan::build(ctx);
    let gameplay = crate::checks::Gameplay::inspect(ctx, &mut plan);
    plan.issues.require_valid()?;
    if plan.order.is_empty() {
        return Err("No available enabled mods / 没有可参与排障的启用项".into());
    }
    let groups = group(&plan);
    let inputs = crate::checks::approval_inputs(ctx, &plan)?;
    let fingerprint =
        hash(serde_json::to_vec(&(ctx, &groups, inputs, gameplay.hashes)).map_err(|_| INVALID)?);
    let answers = match &payload["answers"] {
        Value::Null => &[][..],
        Value::Array(values) if values.len() <= 48 => &values[..],
        _ => return Err(INVALID.into()),
    };
    if !payload.is_null() && !payload.is_object() {
        return Err(INVALID.into());
    }
    if (!answers.is_empty() || !payload["fingerprint"].is_null())
        && payload["fingerprint"].as_str() != Some(&fingerprint)
    {
        return Err(STALE.into());
    }
    let mut candidates: Vec<_> = (0..groups.len()).collect();
    let mut complement = false;
    let mut stage = "test";
    for answer in answers {
        if stage != "test" {
            return Err(INVALID.into());
        }
        let fault = match answer.as_str() {
            Some("fault") => true,
            Some("clear") => false,
            _ => return Err(INVALID.into()),
        };
        let split = candidates.len().div_ceil(2);
        if fault {
            if complement {
                candidates.drain(..split);
            } else {
                candidates.truncate(split);
            }
            if candidates.len() == 1 {
                stage = "suspect"
            }
            complement = false;
        } else if candidates.len() == 1 {
            stage = "notReproduced";
        } else if complement {
            // Both halves work in isolation. Do not assign blame to the untested half.
            stage = "interaction";
        } else {
            complement = true;
        }
    }
    let split = candidates.len().div_ceil(2);
    let selected = if stage != "test" {
        &[][..]
    } else if complement {
        &candidates[split..]
    } else {
        &candidates[..split]
    };
    let selection = if stage == "test" {
        let mut active = vec![false; plan.nodes.len()];
        for &g in selected {
            for &k in &groups[g] {
                active[k] = true;
            }
        }
        let names = |native: bool| {
            plan.order
                .iter()
                .filter(|&&i| active[i] && plan.nodes[i].native == native)
                .map(|&i| plan.nodes[i].id())
                .collect::<Vec<_>>()
        };
        json!({"fingerprint":fingerprint,"answers":answers,"packages":names(false),"natives":names(true)})
    } else {
        Value::Null
    };
    let labels = plan
        .nodes
        .iter()
        .map(|node| json!({"title":node.title,"kind":node.kind()}))
        .collect::<Vec<_>>();
    Ok(
        json!({"stage":stage,"groups":groups,"nodes":labels,"candidates":candidates,"selected":selected,
        "complement":complement,"fingerprint":fingerprint,"answers":answers,"selection":selection}),
    )
}
