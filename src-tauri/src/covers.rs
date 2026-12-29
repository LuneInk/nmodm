//! Artwork is keyed only by built-in Steam IDs. No renderer-provided URLs.
use crate::{games::Game, settings, storage::*};
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat, ImageReader, codecs::jpeg::JpegEncoder};
use serde_json::{Value, json};
use std::{
    io::Cursor,
    path::{Path, PathBuf},
};

const CUSTOM: u64 = 12 << 20;
const STEAM: u64 = 4 << 20;
const BAD: &str = "请选择有效的 JPG 或 PNG（最大 12 MiB，2400 万像素） / Choose a JPG or PNG up to 12 MiB and 24 MP";
type Artwork = (Vec<u8>, ImageFormat, DynamicImage);

fn decode(data: Vec<u8>, hero: bool) -> Result<Artwork> {
    ensure!(
        (33..=if hero { STEAM } else { CUSTOM }).contains(&(data.len() as u64)),
        BAD
    );
    let fmt = image::guess_format(&data)?;
    ensure!(matches!(fmt, ImageFormat::Jpeg | ImageFormat::Png), BAD);
    let reader = || ImageReader::with_format(Cursor::new(&data), fmt);
    let (w, h) = reader().into_dimensions()?;
    ensure!(
        w > 0 && h > 0 && w <= 8192 && h <= 8192 && w * h <= 24_000_000,
        BAD
    );
    if hero {
        ensure!(
            w >= 800 && (2.8..=3.4).contains(&(w as f64 / h as f64)),
            BAD
        )
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(w);
    limits.max_image_height = Some(h);
    limits.max_alloc = Some(144 << 20);
    let mut input = reader();
    input.limits(limits);
    let pic = input.decode()?;
    ensure!(pic.width() == w && pic.height() == h, BAD);
    Ok((data, fmt, pic))
}
fn jpeg(pic: &DynamicImage, w: u32, h: u32) -> Result<Vec<u8>> {
    let scaled = if pic.width() > w || pic.height() > h {
        pic.thumbnail(w, h)
    } else {
        pic.clone()
    };
    let mut data = vec![];
    JpegEncoder::new_with_quality(&mut data, if w <= 400 { 83 } else { 92 })
        .encode_image(&scaled.to_rgb8())?;
    ensure!(!data.is_empty() && data.len() <= CUSTOM as usize, BAD);
    Ok(data)
}
fn from_file(path: &Path, hero: bool) -> Option<Artwork> {
    decode(bytes(path, if hero { STEAM } else { CUSTOM }).ok()?, hero).ok()
}
fn personal(g: &Game) -> PathBuf {
    g.root
        .join("Covers")
        .join("custom")
        .join(format!("{}.jpg", g.id))
}
fn library(g: &Game) -> Option<Artwork> {
    let steam = settings::steam_root(g)
        .ok()?
        .join("appcache")
        .join("librarycache");
    let app = g.base.steam;
    let folder = steam.join(app);
    safe(&folder).ok()?;
    for file in [
        folder.join("library_hero.jpg"),
        folder.join("library_hero_2x.jpg"),
        steam.join(format!("{app}_library_hero.jpg")),
        folder.join("library_hero.png"),
        steam.join(format!("{app}_library_hero.png")),
    ] {
        if let Some(pic) = from_file(&file, true) {
            return Some(pic);
        }
    }
    for entry in std::fs::read_dir(folder).ok()?.take(32).flatten() {
        let file = entry.path();
        let Some(name) = file.file_stem().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.len() != 40 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        if file.extension().is_none() {
            for f in ["library_hero.jpg", "library_hero.png"] {
                if let Some(pic) = from_file(&file.join(f), true) {
                    return Some(pic);
                }
            }
        } else if let Some(pic) = from_file(&file, true) {
            return Some(pic);
        }
    }
    None
}
fn display(pic: Artwork, source: &str, small: bool) -> Result<Value> {
    let (data, fmt) = if small {
        (jpeg(&pic.2, 360, 144)?, ImageFormat::Jpeg)
    } else {
        (pic.0, pic.1)
    };
    Ok(
        json!({"source":source,"image":format!("data:{};base64,{}",fmt.to_mime_type(),STANDARD.encode(data))}),
    )
}
pub fn get(g: &Game, small: bool) -> Result<Value> {
    if let Some(pic) = from_file(&personal(g), false) {
        return display(pic, "custom", small);
    }
    if let Some(pic) = library(g) {
        return display(pic, "library", small);
    }
    Ok(Value::Null)
}
pub fn change(g: &Game, op: &str) -> Result<Value> {
    let file = personal(g);
    if op == "reset" {
        remove(&file)?;
        return Ok(json!(true));
    }
    ensure!(op == "choose", "Invalid cover action");
    let Some(source) = rfd::FileDialog::new()
        .add_filter("JPG / PNG", &["jpg", "jpeg", "png"])
        .pick_file()
    else {
        return Ok(json!(false));
    };
    let pic = decode(bytes(&source, CUSTOM)?, false).map_err(|_| anyhow::anyhow!(BAD))?;
    atomic(&file, jpeg(&pic.2, 3840, 2160)?)?;
    Ok(json!(true))
}
