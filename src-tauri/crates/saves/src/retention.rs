//! Automatic cleanup is opt-in per file. A matching filename or ZIP wrapper
//! alone never establishes ownership. Only a verified, locked handle is removed.
use crate::{
    archive,
    backup::{generated, Inventory},
    location, BUSY, CHANGED,
};
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
    ptr::{null, null_mut},
    time::Instant,
};
use tempfile::NamedTempFile;
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_LOCAL_MACHINE,
        CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
    Storage::FileSystem::{
        FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    },
};

type Hash = [u8; 32];
const RECEIPTS: &str = ".nmodm-auto-v1";
const MAX_PROOF: u64 = 4096;
const MAX_CANDIDATES: usize = 512;
const MAX_REMOVALS: usize = 16;

pub(crate) struct Evidence {
    scope: Hash,
    layout: Hash,
    id: Hash,
    zip: Hash,
}

fn dpapi(bytes: &mut [u8], protect: bool) -> Result<Vec<u8>> {
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_PROOF as usize,
        CHANGED
    );
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: input borrows a live bounded byte slice. No prompt, description,
    // network service or user credential is required. DPAPI owns the output.
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_LOCAL_MACHINE | CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    ensure!(ok != 0 && !output.pbData.is_null(), BUSY);
    // SAFETY: on success DPAPI returns this many initialized bytes allocated
    // by LocalAlloc. Free that allocation once after copying a bounded result.
    let data = unsafe {
        let result = (u64::from(output.cbData) <= MAX_PROOF)
            .then(|| std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec());
        LocalFree(output.pbData.cast());
        result
    };
    data.context(CHANGED)
}

pub(super) fn info(file: &File) -> Result<BY_HANDLE_FILE_INFORMATION> {
    let mut data = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the file is live and the result points to the correct writable type.
    ensure!(
        unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut data) } != 0,
        BUSY
    );
    ensure!(data.nFileIndexHigh != 0 || data.nFileIndexLow != 0, CHANGED);
    Ok(data)
}

fn identity(file: &File) -> Result<Hash> {
    let data = info(file)?;
    let mut digest = Sha256::new();
    for v in [
        data.dwVolumeSerialNumber,
        data.nFileIndexHigh,
        data.nFileIndexLow,
        data.ftCreationTime.dwHighDateTime,
        data.ftCreationTime.dwLowDateTime,
    ] {
        digest.update(v.to_le_bytes());
    }
    Ok(digest.finalize().into())
}

pub(super) fn pin(path: &Path, directory: bool) -> Result<File> {
    let before = location::inspect(path)?.context(BUSY)?;
    ensure!(before.is_dir() == directory, CHANGED);
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(path)
        .context(BUSY)?;
    let current = file.metadata().context(BUSY)?;
    location::reject_link(&current)?;
    ensure!(current.is_dir() == directory, CHANGED);
    Ok(file)
}

fn scope(dir: &File, source: &Path) -> Result<Hash> {
    let path = std::fs::canonicalize(source).context(BUSY)?;
    let source_handle = pin(source, source.is_dir())?;
    let mut digest = Sha256::new();
    digest.update(b"nmodm-save-source-v1");
    digest.update(identity(dir)?);
    digest.update(identity(&source_handle)?);
    digest.update(path.to_str().context(BUSY)?.to_lowercase().as_bytes());
    Ok(digest.finalize().into())
}

fn hash_zip(file: &mut File, start: Instant) -> Result<Hash> {
    let len = file.metadata()?.len();
    ensure!((1..=archive::MAX_ARCHIVE).contains(&len), CHANGED);
    file.rewind()?;
    let mut digest = Sha256::new();
    let mut left = len;
    let mut buffer = [0u8; 32 * 1024];
    while left > 0 {
        archive::check(start)?;
        let n = buffer.len().min(left as usize);
        file.read_exact(&mut buffer[..n])?;
        digest.update(&buffer[..n]);
        left -= n as u64;
    }
    ensure!(file.metadata()?.len() == len, CHANGED);
    Ok(digest.finalize().into())
}

// The directory and its file ID can remain unchanged while one character,
// account, or extension disappears. Group by the exact relative slot names
// from the already verified ZIP input, never by the current directory alone.
fn slot_layout(inventory: &Inventory) -> Result<Hash> {
    ensure!(inventory.has_complete_slots(), CHANGED);
    let mut digest = Sha256::new();
    digest.update(b"nmodm-save-slots-v1");
    // Inventory uses a BTreeMap. Length prefixes avoid ambiguous boundaries.
    for (slot, _) in inventory.slots() {
        digest.update((slot.len() as u64).to_le_bytes());
        digest.update(slot.as_bytes());
    }
    Ok(digest.finalize().into())
}

pub(crate) fn capture(
    dir: &Path,
    source: &Path,
    inventory: &Inventory,
    new_zip: &mut File,
    start: Instant,
) -> Result<Evidence> {
    Ok(Evidence {
        scope: scope(&pin(dir, true)?, source)?,
        layout: slot_layout(inventory)?,
        id: identity(new_zip)?,
        zip: hash_zip(new_zip, start)?,
    })
}

fn bound_name(file: &File, name: &str) -> Result<Hash> {
    let stamp = info(file)?;
    ensure!(stamp.nNumberOfLinks == 1, CHANGED);
    let mut digest = Sha256::new();
    digest.update(identity(file)?);
    digest.update(name.as_bytes());
    for field in [
        stamp.ftLastWriteTime.dwLowDateTime,
        stamp.ftLastWriteTime.dwHighDateTime,
        stamp.nFileSizeHigh,
        stamp.nFileSizeLow,
    ] {
        digest.update(field.to_le_bytes());
    }
    Ok(digest.finalize().into())
}

// Prevent replacement or modification between verification and deletion.
pub(super) fn candidate(path: &Path) -> Result<File> {
    let before = location::inspect(path)?
        .filter(|m| m.is_file())
        .context(BUSY)?;
    let file = OpenOptions::new()
        .access_mode(FILE_GENERIC_READ | DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .context(BUSY)?;
    let after = file.metadata()?;
    location::reject_link(&after)?;
    ensure!(
        location::same(&before, &after) && info(&file)?.nNumberOfLinks == 1,
        CHANGED
    );
    Ok(file)
}

pub(super) fn dispose(file: File) -> Result<()> {
    let mark = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the exact live handle checked above was opened with DELETE. Use
    // the documented structure and size instead of deleting a reopened path.
    ensure!(
        unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                (&mark as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of_val(&mark) as u32,
            )
        } != 0,
        BUSY
    );
    Ok(())
}

const STALE: &str =
    "Backup changed. Refresh the list and try again. / 备份已变化，请刷新列表后重试。";

// The confirmation covers one archive, one operation, and for restores, one
// destination. Do not accept a newly visible legacy file with the same name.
// Bind the destination that the user saw, including its on-disk identity.
// Cloud sync can replace a folder with the same name, size and timestamps.
// Check once before confirmation, again before staging and once at commit.
pub(crate) fn destination_stamp(root: &Path, target: &Path, start: Instant) -> Result<Hash> {
    let mut digest = Sha256::new();
    digest.update(b"nmodm-restore-target-v1");
    if let Some(previous) = location::check_save(root, target)? {
        ensure!(previous.is_dir(), CHANGED);
        let dir = pin(target, true)?;
        digest.update(b"dir");
        digest.update(identity(&dir)?);
        let inventory = Inventory::scan(target, start)?;
        let mut buffer = vec![0u8; 128 * 1024];
        for (name, (path, expected)) in &inventory.files {
            archive::check(start)?;
            let (mut file, metadata) = location::open(path)?;
            ensure!(location::same(expected, &metadata), CHANGED);
            digest.update((name.len() as u64).to_le_bytes());
            digest.update(name.as_bytes());
            digest.update(identity(&file)?);
            digest.update(metadata.len().to_le_bytes());
            let mut left = metadata.len();
            while left > 0 {
                archive::check(start)?;
                let n = buffer.len().min(left as usize);
                file.read_exact(&mut buffer[..n]).context(BUSY)?;
                digest.update(&buffer[..n]);
                left -= n as u64;
            }
            ensure!(
                location::same(&metadata, &file.metadata().context(BUSY)?),
                CHANGED
            );
        }
        inventory.unchanged(target, start)?;
        ensure!(
            location::same(&previous, &dir.metadata().context(BUSY)?),
            CHANGED
        );
    } else {
        digest.update(b"absent");
    }
    Ok(digest.finalize().into())
}

fn manual_stamp(path: &Path, file: &mut File, target: Option<(&Path, Hash)>) -> Result<String> {
    let mut digest = Sha256::new();
    digest.update(b"nmodm-review-backup-v2");
    digest.update(bound_name(file, path.to_str().context(STALE)?)?);
    digest.update(hash_zip(file, Instant::now())?);
    file.rewind()?;
    if let Some((target, snapshot)) = target {
        digest.update(b"restore:");
        digest.update(snapshot);
        digest.update(target.to_str().context(STALE)?);
    } else {
        digest.update(b"delete");
    }
    Ok(format!("{:x}", digest.finalize()))
}

pub(crate) fn review(
    root: &Path,
    name: &str,
    revision: &str,
    target: Option<&Path>,
) -> Result<String> {
    let path = location::resolve(root, name)?;
    let (mut file, meta) = location::open(&path)?;
    let folder = if path.parent() == Some(root.join("Backup").as_path()) {
        "Backup"
    } else {
        "CDBAK"
    };
    let row = location::ArchiveRow::new(location::basename(&path)?.to_owned(), folder, &meta);
    ensure!(row.revision == revision, STALE);
    let bound = match target {
        Some(dest) => Some((dest, destination_stamp(root, dest, Instant::now())?)),
        None => None,
    };
    manual_stamp(&path, &mut file, bound)
}

pub(crate) fn verify_restore(
    path: &Path,
    file: &mut File,
    target: &Path,
    snapshot: Hash,
    token: &str,
) -> Result<()> {
    ensure!(
        manual_stamp(path, file, Some((target, snapshot)))? == token,
        STALE
    );
    Ok(())
}

pub(crate) fn delete(path: &Path, token: &str) -> Result<()> {
    let mut file = candidate(path)?;
    ensure!(manual_stamp(path, &mut file, None)? == token, STALE);
    dispose(file)
}

pub(crate) fn rotate(
    root: &Path,
    source: &Path,
    created: &Path,
    keep: usize,
    proof: &Evidence,
    start: Instant,
) -> Result<(usize, usize)> {
    let dir = root.join("Backup");
    let name = location::basename(created)?;
    ensure!(
        created.parent() == Some(&dir) && generated(name) && (1..=100).contains(&keep),
        CHANGED
    );
    let directory = pin(&dir, true)?;
    ensure!(scope(&directory, source)? == proof.scope, CHANGED);
    let receipts = dir.join(RECEIPTS);
    location::directory(&receipts)?;
    let _pinned = pin(&receipts, true)?;
    let (mut newest, _) = location::open(created)?;
    ensure!(identity(&newest)? == proof.id, CHANGED);
    // Recheck the published bytes and hold the no-write, no-delete handle
    // until the rotation finishes. Older 96-byte proofs lack slot coverage.
    ensure!(hash_zip(&mut newest, start)? == proof.zip, CHANGED);
    let mut body = [
        proof.scope,
        proof.layout,
        bound_name(&newest, name)?,
        proof.zip,
    ]
    .concat();
    let mut temp = NamedTempFile::new_in(&receipts)?;
    temp.write_all(&dpapi(&mut body, true)?)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(receipts.join(format!("{name}.proof")))
        .context(BUSY)?;

    let mut names = location::archives(&dir)?;
    names.retain(|n| generated(n) && n.as_str() < name);
    names.sort_unstable();
    let mut keep_left = keep - 1;
    let mut removed = 0;
    let mut skipped = 0;
    let mut remaining = archive::MAX_TOTAL;
    for (i, old) in names.iter().rev().enumerate() {
        if i >= MAX_CANDIDATES || removed >= MAX_REMOVALS || archive::check(start).is_err() {
            skipped += names.len() - i;
            break;
        }
        let mut verify = || -> Result<bool> {
            let mut receipt = candidate(&receipts.join(format!("{old}.proof")))?;
            let size = receipt.metadata()?.len();
            ensure!((1..=MAX_PROOF).contains(&size), CHANGED);
            let mut sealed = vec![0u8; size as usize];
            receipt.read_exact(&mut sealed)?;
            let data = dpapi(&mut sealed, false)?;
            ensure!(
                data.len() == 128 && data[..32] == proof.scope && data[32..64] == proof.layout,
                CHANGED
            );
            let mut zip = candidate(&dir.join(old))?;
            ensure!(data[64..96] == bound_name(&zip, old)?, CHANGED);
            if keep_left > 0 {
                keep_left -= 1;
                return Ok(false);
            }
            let size = zip.metadata()?.len();
            ensure!(size <= remaining, CHANGED);
            remaining -= size;
            ensure!(data[96..] == hash_zip(&mut zip, start)?, CHANGED);
            dispose(zip)?;
            let _ = dispose(receipt);
            Ok(true)
        };
        match verify() {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(_) => skipped += 1,
        }
    }
    Ok((removed, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::{create, Kind};
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn a_legacy_receipt_without_a_slot_list_is_preserved() -> Result<()> {
        let tmp = tempdir()?;
        let source = tmp.path().join("存档");
        fs::create_dir(&source)?;
        fs::write(source.join("A.sl2"), b"slot A")?;
        let auto = || create(tmp.path(), &source, Kind::Auto { keep: 1 }, &mut |_, _| {});
        let first = auto()?;
        let first = Path::new(first["backupPath"].as_str().unwrap());
        let name = location::basename(first)?;
        let dir = first.parent().unwrap();
        let file = File::open(first)?;
        let mut legacy = [
            scope(&pin(dir, true)?, &source)?,
            bound_name(&file, name)?,
            hash_zip(&mut file.try_clone()?, Instant::now())?,
        ]
        .concat();
        drop(file);
        let path = dir.join(RECEIPTS).join(format!("{name}.proof"));
        fs::write(&path, dpapi(&mut legacy, true)?)?;
        let second = auto()?;
        assert_eq!(second["pruned"], 0);
        assert!(second["warning"].is_string() && first.is_file() && path.is_file());
        Ok(())
    }

    #[test]
    fn a_modified_newly_published_zip_cannot_rotate_older_backups() -> Result<()> {
        let tmp = tempdir()?;
        let source = tmp.path().join("存档");
        fs::create_dir(&source)?;
        fs::write(source.join("A.sl2"), b"slot A")?;
        let old = create(tmp.path(), &source, Kind::Auto { keep: 1 }, &mut |_, _| {})?;
        let old = Path::new(old["backupPath"].as_str().unwrap());
        let dir = old.parent().unwrap();
        let start = Instant::now();
        let slots = Inventory::scan(&source, start)?;
        let mut temp = NamedTempFile::new_in(dir)?;
        temp.write_all(&fs::read(old)?)?;
        let evidence = capture(dir, &source, &slots, temp.as_file_mut(), start)?;
        let published = dir.join("auto-9999-12-31T23-59-59-999Z.zip");
        drop(temp.persist_noclobber(&published)?);
        fs::write(&published, b"changed before rotation")?;
        assert!(rotate(tmp.path(), &source, &published, 1, &evidence, start).is_err());
        assert!(old.is_file() && published.is_file());
        Ok(())
    }
}
