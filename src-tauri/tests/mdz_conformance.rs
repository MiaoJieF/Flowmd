//! M2 conformance tests for Flowmd's `.mdz` layer, driven by the shared MDZip spec
//! fixtures (mdzip-core 0.1.0 / spec v1.2.1, see `tests/fixtures/SPEC-FIXTURES.json`).
//!
//! Covered: §10.5 shared fixtures (open / reject / limits), §10.3 scenario matrix
//! (no-manifest save, recovered entry point, project mode), round-trip preservation
//! (§6.3 / §14.1), hostile-content archive opens cleanly, and `.md` → `.mdz` packing.

use flowmd_lib::mdz_ops::{
    add_binary_files, apply_update, create_document, create_project_bytes, delete_entry, normalize_new_entry,
    open_archive_bytes, open_archive_file, pack_markdown_file, rename_entry, set_entry_point, OpenArchive,
};
use mdzip_core::{MdzArchive, Mode, Update};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures")
}

fn fx(name: &str) -> PathBuf {
    fixtures().join(name)
}

fn read_fixture_json(name: &str) -> Value {
    let raw = std::fs::read_to_string(fx(name)).expect("fixture json readable");
    serde_json::from_str(&raw).expect("fixture json valid")
}

fn temp_dir(tag: &str) -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!(
        "flowmd-it-{}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst),
        tag
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir created");
    dir
}

fn open_ready(name: &str) -> MdzArchive {
    match open_archive_file(&fx(name), None).expect("fixture opens") {
        OpenArchive::Ready { archive, .. } => archive,
        OpenArchive::NeedChoice { .. } => panic!("{name}: unexpected NeedChoice"),
    }
}

// ---------------------------------------------------------------------------
// §10.5 shared fixtures: open / reject / limits
// ---------------------------------------------------------------------------

#[test]
fn fixtures_open_or_reject_as_spec_expects() {
    // --- archives that must open -------------------------------------------
    for name in [
        "minimal.mdz",
        "with-manifest.mdz",
        "project-mode.mdz",
        "round-trip.mdz",
        "hostile-content.mdz",
        "line-endings-crlf.mdz",
        "symlink-entries.mdz",
    ] {
        match open_archive_file(&fx(name), None) {
            Ok(OpenArchive::Ready { archive, entry_point, conformance, .. }) => {
                assert_eq!(entry_point, "index.md", "{name}: entry point");
                assert_eq!(conformance, "conforming", "{name}: conformance");
                assert!(archive.documents().iter().any(|d| *d == "index.md"), "{name}: index.md is a document");
            }
            Ok(OpenArchive::NeedChoice { .. }) => panic!("{name}: unexpected NeedChoice"),
            Err(e) => panic!("{name}: unexpected error {} {}", e.code, e.message),
        }
    }

    // minimal.mdz: no manifest, single document → discovery resolves index.md, info diagnostic.
    let minimal = open_ready("minimal.mdz");
    assert!(minimal.manifest().is_none());
    let diags: Vec<String> = minimal.validate().iter().map(|d| d.code.to_string()).collect();
    assert!(diags.iter().any(|c| c == "INFO_NO_MANIFEST"), "minimal.mdz should report INFO_NO_MANIFEST, got {diags:?}");

    // with-manifest.mdz: manifest title is used; non-entry documents stay addressable.
    let with_manifest = open_ready("with-manifest.mdz");
    assert_eq!(with_manifest.title(), Some("Guide"));
    let docs = with_manifest.documents();
    assert!(docs.contains(&"README.md") && docs.contains(&"index.md"));
    assert!(with_manifest.validate().is_empty(), "with-manifest.mdz should validate cleanly");

    // project-mode.mdz (§5.7.6): project mode, each document independently readable.
    let project = open_ready("project-mode.mdz");
    assert_eq!(project.mode(), Mode::Project);
    let docs = project.documents();
    for d in ["index.md", "chapters/one.md", "chapters/two.md"] {
        assert!(docs.contains(&d), "project mode must expose {d}, got {docs:?}");
        assert!(!project.read_bytes(d).unwrap().is_empty(), "{d} should have content");
    }
    assert_eq!(project.documents().len(), 3, "documents must not be joined or synthesized");

    // line-endings-crlf.mdz (§12.2): stored CRLF bytes are readable and intact.
    let crlf = open_ready("line-endings-crlf.mdz");
    let raw = crlf.read_bytes("index.md").unwrap();
    assert!(raw.windows(2).any(|w| w == b"\r\n"), "fixture should store CRLF bytes");

    // hostile-content.mdz: opens cleanly; rendering-time protection is the frontend's job.
    let hostile = open_ready("hostile-content.mdz");
    assert!(hostile.find("index.md").is_some());
    assert!(hostile.find("images/script.svg").is_some(), "hostile svg is still an addressable entry");

    // --- archives that must be rejected ------------------------------------
    let err_of = |name: &str| match open_archive_file(&fx(name), None) {
        Err(e) => e.code,
        Ok(_) => panic!("{name}: expected rejection"),
    };
    assert_eq!(err_of("invalid-bad-entrypoint.mdz"), "ERR_ENTRYPOINT_MISSING");
    assert_eq!(err_of("invalid-missing-index.mdz"), "ERR_ENTRYPOINT_MISSING");
    assert_eq!(err_of("unsupported-compression.mdz"), "ERR_ZIP_INVALID");
    for name in ["limit-high-ratio.mdz", "limit-overlapping-entries.mdz"] {
        let code = err_of(name);
        assert!(
            code == "ERR_LIMIT_EXCEEDED" || code == "ERR_ZIP_INVALID",
            "{name}: expected limit rejection, got {code}"
        );
    }
}

#[test]
fn symlink_entries_are_never_followed_or_listed_as_documents() {
    let archive = open_ready("symlink-entries.mdz");
    let docs = archive.documents();
    for doc in ["index.md", "notes.md", "docs/page.md"] {
        assert!(docs.contains(&doc), "{doc} should be a regular document, got {docs:?}");
    }
    for link in ["shortcut.md", "linked", "escape.md"] {
        assert!(!docs.contains(&link), "symlink {link} must not be listed as a document");
        assert!(archive.find(link).is_none(), "symlink {link} must not resolve via find()");
    }
    assert!(archive.read_bytes("shortcut.md").is_err(), "reading a symlink entry must fail");
    assert!(archive.find("linked/page.md").is_none(), "no path may resolve through a symlink");
    let warnings: Vec<_> = archive.validate().into_iter().filter(|d| d.level == mdzip_core::Level::Warning).collect();
    assert_eq!(warnings.len(), 3, "each symlink entry should be reported to the user");
}

#[test]
fn forged_size_entry_is_readable_as_index_but_never_as_the_blob() {
    // §13.1 T-018: either reject at open, or open and fail reading data/blob.bin with a stable code.
    let archive = open_ready("limit-forged-size.mdz");
    assert!(!archive.read_bytes("index.md").unwrap().is_empty(), "index.md must stay readable");
    match archive.read_bytes("data/blob.bin") {
        Ok(bytes) => panic!("forged-size entry returned {} bytes", bytes.len()),
        Err(e) => assert!(
            matches!(e.code().as_str(), "ERR_ZIP_INVALID" | "ERR_LIMIT_EXCEEDED"),
            "unexpected code {}",
            e.code().as_str()
        ),
    }
}

// ---------------------------------------------------------------------------
// §10.3 scenario matrix: bare archive / recovered entry point / save semantics
// ---------------------------------------------------------------------------

#[test]
fn saving_without_a_manifest_writes_one() {
    let archive = open_ready("minimal.mdz");
    assert!(archive.manifest().is_none());
    let reopened = apply_update(&archive, &[], None, None, "conforming", "index.md").expect("save ok");
    let manifest = reopened.manifest().expect("manifest.json added on save");
    assert_eq!(manifest.get("entryPoint").and_then(|v| v.as_str()), Some("index.md"));
    assert_eq!(reopened.entry_point().unwrap(), "index.md");
    assert!(reopened.validate().iter().all(|d| d.code != "INFO_NO_MANIFEST"), "no-manifest info must be gone");
    // Producer bookkeeping is written.
    let producer = manifest.get("producer").expect("producer written");
    assert_eq!(producer.pointer("/application/name").and_then(|v| v.as_str()), Some("Flowmd"));
    assert_eq!(producer.pointer("/core/name").and_then(|v| v.as_str()), Some("mdzip-core-rust"));
}

#[test]
fn manifest_less_multi_document_archive_requires_choice_then_recovers() {
    let zip = build_stored_zip(&[("a.md", b"# A\n"), ("b.md", b"# B\n")]);
    match open_archive_bytes(zip.clone(), None).expect("opens") {
        OpenArchive::NeedChoice { code, candidates, .. } => {
            assert_eq!(code, "ERR_ENTRYPOINT_UNRESOLVED");
            assert_eq!(candidates, vec!["a.md".to_string(), "b.md".to_string()]);
        }
        OpenArchive::Ready { .. } => panic!("ambiguous archive must not auto-pick a document"),
    }

    // Unknown override → rejected, never guessed.
    let err = open_archive_bytes(zip.clone(), Some("nope.md")).err().expect("override must be validated");
    assert_eq!(err.code, "ERR_ENTRYPOINT_UNRESOLVED");

    // Explicit choice → recovered session with a note; saving persists the choice into the manifest.
    let (archive, conformance, note) = match open_archive_bytes(zip, Some("b.md")).expect("override ok") {
        OpenArchive::Ready { archive, entry_point, conformance, recovery_note } => {
            assert_eq!(entry_point, "b.md");
            (archive, conformance, recovery_note)
        }
        _ => unreachable!(),
    };
    assert_eq!(conformance, "recovered");
    assert!(note.as_deref().unwrap_or("").contains("b.md"));
    assert!(archive.manifest().is_none());

    let reopened = apply_update(&archive, &[], None, None, &conformance, "b.md").expect("recovered save ok");
    assert_eq!(reopened.manifest().and_then(|m| m.get("entryPoint")).and_then(|v| v.as_str()), Some("b.md"));
    assert_eq!(reopened.entry_point().unwrap(), "b.md");
    // Second save stays stable and keeps both documents.
    let again = apply_update(&reopened, &[], None, None, "conforming", "b.md").expect("second save ok");
    assert_eq!(again.entry_point().unwrap(), "b.md");
    assert_eq!(again.documents().len(), 2);
}

#[test]
fn single_document_archive_without_manifest_needs_no_choice() {
    let zip = build_stored_zip(&[("only.md", b"# Only\n")]);
    match open_archive_bytes(zip, None).expect("opens") {
        OpenArchive::Ready { entry_point, conformance, .. } => {
            assert_eq!(entry_point, "only.md");
            assert_eq!(conformance, "conforming");
        }
        OpenArchive::NeedChoice { .. } => panic!("single document resolves by discovery"),
    }
}

#[test]
fn entry_point_override_must_name_a_markdown_document() {
    let project = open_ready("project-mode.mdz");
    // Choosing a non-document (a resource) is refused by the save self-check.
    let err = apply_update(&project, &[], None, Some("chapters/../../etc.md"), "conforming", "index.md").err();
    assert!(err.is_some(), "bogus entry point must fail");
    // Choosing another real document is accepted and persisted.
    let reopened = apply_update(&project, &[], None, Some("chapters/two.md"), "conforming", "index.md").expect("valid override");
    assert_eq!(reopened.entry_point().unwrap(), "chapters/two.md");
    assert_eq!(reopened.documents().len(), 3);
}

#[test]
fn edited_documents_are_normalized_to_lf_and_unknown_fields_survive() {
    let archive = read_fixture_archive("round-trip.mdz");
    let docs = vec![("index.md".to_string(), "# New heading\r\n\r\nline\r\n".to_string())];
    let reopened = apply_update(&archive, &docs, Some("New title"), None, "conforming", "index.md").expect("save ok");
    let stored = reopened.read_bytes("index.md").unwrap();
    assert!(!stored.contains(&b'\r'), "Markdown is stored with LF line endings (§12.2)");
    assert!(String::from_utf8_lossy(&stored).starts_with("# New heading\n"));
    assert_eq!(reopened.title(), Some("New title"));
    let manifest_value = Value::Object(reopened.manifest().unwrap().clone());
    assert_eq!(manifest_value.pointer("/spec/x-negotiated"), Some(&serde_json::json!(["1.1.0", "1.2.0"])));
}

fn read_fixture_archive(name: &str) -> MdzArchive {
    match open_archive_file(&fx(name), None).expect("fixture opens") {
        OpenArchive::Ready { archive, .. } => archive,
        OpenArchive::NeedChoice { .. } => panic!("{name}: unexpected NeedChoice"),
    }
}

// ---------------------------------------------------------------------------
// Round-trip preservation (§6.3, §14.1) — driven by round-trip-expectations.json
// ---------------------------------------------------------------------------

#[test]
fn round_trip_preserves_untouched_entries_and_unknown_manifest_fields() {
    let exp = read_fixture_json("round-trip-expectations.json");
    let preserved_values = exp["preservedManifestValues"].as_array().expect("array");
    let preserved_entries = exp["preservedEntries"].as_array().expect("array");
    let flows = exp["flows"].as_array().expect("array");
    assert_eq!(flows.len(), 5);

    for flow in flows {
        let name = flow["name"].as_str().unwrap_or("?");
        let mut changes: Vec<String> = flow["changes"].as_array().map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect()).unwrap_or_default();
        let removes: Vec<String> = flow["removes"].as_array().map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect()).unwrap_or_default();
        let adds: Vec<String> = flow["adds"].as_array().map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect()).unwrap_or_default();
        changes.extend(adds.iter().cloned());

        let mut archive = read_fixture_archive("round-trip.mdz");
        for round in 0..2 {
            // Run the flow, then verify invariants after every save.
            let next: MdzArchive = match flow["name"].as_str().unwrap() {
                "open and save without an edit" => {
                    apply_update(&archive, &[], None, None, "conforming", "index.md").expect("save ok")
                }
                "change a recognized manifest field" => {
                    apply_update(&archive, &[], Some("Edited title"), None, "conforming", "index.md").expect("save ok")
                }
                "edit document content" => {
                    let current = String::from_utf8(archive.read_bytes("index.md").unwrap()).unwrap();
                    let edited = format!("{current}\nAppended line {round}.\n");
                    apply_update(&archive, &[("index.md".to_string(), edited)], None, None, "conforming", "index.md").expect("save ok")
                }
                "add a resource" => {
                    let docs = vec![("images/added.png".to_string(), "fake-png-bytes".to_string())];
                    apply_update(&archive, &docs, None, None, "conforming", "index.md").expect("save ok")
                }
                "remove a recognized resource" => {
                    // Flowmd's save API edits documents; removal goes straight through the core's Update.
                    let current = String::from_utf8(archive.read_bytes("index.md").unwrap()).unwrap();
                    let edited = format!("{current}\nLink removed {round}.\n");
                    // Entry removal isn't exposed by Flowmd's UI yet, so this flow goes through
                    // mdzip-core's Update directly (manifest fields stay untouched).
                    let mut update = Update::new().write("index.md", edited.as_bytes());
                    if archive.find("docs/guide.md").is_some() {
                        update = update.remove("docs/guide.md");
                    }
                    let bytes = archive.update(&update).expect("core update ok");
                    MdzArchive::open(bytes).expect("reopen ok")
                }
                other => panic!("unknown flow {other}"),
            };

            // (1) Unknown / recognized-but-unmodelled manifest values are JSON-equal.
            let manifest_text = next.read_text("manifest.json").expect("manifest readable");
            let manifest: Value = serde_json::from_str(&manifest_text).expect("manifest is JSON");
            for pv in preserved_values {
                let pointer = pv["pointer"].as_str().unwrap();
                let expected = &pv["value"];
                let actual = manifest.pointer(pointer);
                assert_eq!(
                    actual,
                    Some(expected),
                    "flow '{name}' round {round}: manifest pointer {pointer} changed"
                );
            }
            // Flowbook bookkeeping is refreshed on saves that go through Flowmd's own update path.
            if flow["name"].as_str() != Some("remove a recognized resource") {
                assert_eq!(
                    manifest.pointer("/producer/application/name").and_then(|v| v.as_str()),
                    Some("Flowmd"),
                    "flow '{name}' round {round}: producer.application.name"
                );
            }

            // (2) Untouched entries keep path, byte length and SHA-256.
            for pe in preserved_entries {
                let path = pe["path"].as_str().unwrap();
                if changes.iter().any(|c| c == path) || removes.iter().any(|r| r == path) {
                    continue;
                }
                let stored = next.find(path).unwrap_or_else(|| panic!("flow '{name}' round {round}: entry {path} disappeared"));
                let bytes = next.read_bytes(stored).expect("preserved entry readable");
                assert_eq!(bytes.len() as u64, pe["bytes"].as_u64().unwrap(), "flow '{name}' round {round}: {path} byte length changed");
                assert_eq!(hex(&sha256(&bytes)), pe["sha256"].as_str().unwrap(), "flow '{name}' round {round}: {path} SHA-256 changed");
            }
            for removed in &removes {
                assert!(next.find(removed).is_none(), "flow '{name}' round {round}: {removed} should be removed");
            }
            for added in &adds {
                assert!(next.find(added).is_some(), "flow '{name}' round {round}: {added} should be added");
            }

            // The archive must still open cleanly from its serialized bytes.
            let reopened = MdzArchive::open(next.as_bytes().to_vec()).expect("saved bytes reopen");
            assert_eq!(reopened.entry_point().unwrap(), "index.md", "flow '{name}' round {round}: entry point");
            archive = next;
        }
    }
}

// ---------------------------------------------------------------------------
// `.md` → `.mdz` packaging (mdz_pack_markdown core)
// ---------------------------------------------------------------------------

#[test]
fn pack_markdown_bundles_referenced_local_images_only() {
    let dir = temp_dir("pack");
    let assets = dir.join("assets");
    std::fs::create_dir_all(assets.join("img")).unwrap();
    std::fs::create_dir_all(assets.join("pic")).unwrap();
    std::fs::write(dir.join("outside.png"), b"outside-secret").unwrap();
    std::fs::write(assets.join("img/logo.png"), b"PNG-LOGO").unwrap();
    std::fs::write(assets.join("pic/photo.bin"), b"PHOTO").unwrap();
    let md_path = assets.join("note.md");
    std::fs::write(
        &md_path,
        "# 打包测试\n\n![logo](img/logo.png)\n![remote](https://example.com/a.png)\n<img src=\"pic/photo.bin\" width=\"10\">\n![missing](img/none.png)\n![escape](../../outside.png)\n![data](data:image/png;base64,AAAA)\n",
    )
    .unwrap();
    let dest = dir.join("out.mdz");

    let archive = pack_markdown_file(&md_path, &dest, Some("我的笔记")).expect("pack ok");
    assert_eq!(archive.entry_point().unwrap(), "note.md");
    assert_eq!(archive.mode(), Mode::Document);
    assert_eq!(archive.title(), Some("我的笔记"));
    assert_eq!(archive.find("img/logo.png").map(|p| p.to_string()), Some("img/logo.png".to_string()));
    assert_eq!(archive.find("pic/photo.bin").map(|p| p.to_string()), Some("pic/photo.bin".to_string()));
    assert_eq!(archive.find("img/none.png").is_none(), true, "missing local refs are skipped");
    let packaged: Vec<&str> = archive.files().collect();
    assert!(!packaged.iter().any(|p| p.contains("outside") || p.contains("example.com") || p.contains("data:")), "only safe relative refs: {packaged:?}");
    assert_eq!(archive.documents(), vec!["note.md".to_string()]);
    assert_eq!(archive.read_bytes("img/logo.png").unwrap(), b"PNG-LOGO");
    let manifest = archive.manifest().expect("manifest written by pack");
    let manifest_value = Value::Object(manifest.clone());
    assert_eq!(manifest_value.pointer("/producer/application/name").and_then(|v| v.as_str()), Some("Flowmd"));

    // Written to disk, re-openable through the normal open path.
    assert!(dest.exists());
    match open_archive_file(&dest, None).expect("packed archive opens") {
        OpenArchive::Ready { archive: reopened, entry_point, conformance, .. } => {
            assert_eq!(entry_point, "note.md");
            assert_eq!(conformance, "conforming");
            assert!(reopened.find("assets") .is_none() && reopened.find("img/logo.png").is_some());
        }
        _ => panic!("packed archive must open as Ready"),
    }

    // Title is optional; without it the manifest has no title field and the archive still opens.
    let dest2 = dir.join("untitled.mdz");
    let plain = pack_markdown_file(&md_path, &dest2, None).expect("pack without title ok");
    assert!(plain.title().is_none() || plain.title() == Some("打包测试"), "title falls back to heading, got {:?}", plain.title());

    // Missing source → stable error code, nothing written.
    let missing = pack_markdown_file(&dir.join("nope.md"), &dir.join("nope.mdz"), None).err().expect("missing source fails");
    assert_eq!(missing.code, "ERR_READ");
    assert!(!dir.join("nope.mdz").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Archive editing: create / delete / entry point / add files / new project
// ---------------------------------------------------------------------------

#[test]
fn create_document_adds_lf_document_and_validates_paths() {
    let project = open_ready("project-mode.mdz");
    let reopened = create_document(&project, "notes/新 文档.md", "# 新文档\r\n\r\n内容\r\n").expect("create ok");
    assert!(reopened.documents().iter().any(|d| *d == "notes/新 文档.md"));
    let stored = reopened.read_bytes("notes/新 文档.md").unwrap();
    assert!(!stored.contains(&b'\r'), "new Markdown is stored with LF (§12.2)");
    assert!(String::from_utf8_lossy(&stored).starts_with("# 新文档\n"));
    assert_eq!(reopened.entry_point().unwrap(), "index.md", "creating a document never moves the entry point");
    assert_eq!(reopened.mode(), Mode::Project, "project mode is kept");
    for d in ["index.md", "chapters/one.md", "chapters/two.md"] {
        assert_eq!(reopened.read_bytes(d).unwrap(), project.read_bytes(d).unwrap(), "{d} untouched");
    }
    // NFD input is normalized to NFC.
    assert_eq!(normalize_new_entry("  cafe\u{301}/x.md ").unwrap(), "caf\u{e9}/x.md");
    let nfd = create_document(&reopened, "cafe\u{301}.md", "x").expect("nfd create ok");
    assert!(nfd.documents().iter().any(|d| *d == "caf\u{e9}.md"));

    // Duplicates against existing entries.
    for dup in ["notes/新 文档.md", "index.md", "manifest.json"] {
        let err = create_document(&reopened, dup, "x").err().unwrap_or_else(|| panic!("{dup} must be rejected"));
        assert!(err.code == "ERR_PATH_EXISTS" || err.code == "ERR_PATH_INVALID", "{dup}: {}", err.code);
    }
    // Invalid paths / wrong extension.
    for bad in ["", "   ", "/abs.md", "a\\b.md", "../x.md", "a/../b.md", "notes/", "notes.txt", "index.md/child.md"] {
        assert!(create_document(&reopened, bad, "x").is_err(), "{bad:?} should be rejected");
    }
    assert_eq!(create_document(&reopened, "notes.txt", "x").err().unwrap().code, "ERR_PATH_INVALID");
    assert_eq!(create_document(&reopened, "../x.md", "x").err().unwrap().code, "ERR_PATH_INVALID");
}

#[test]
fn entry_point_document_cannot_be_deleted_and_others_can() {
    let project = open_ready("project-mode.mdz");
    assert_eq!(delete_entry(&project, "index.md", "index.md").err().unwrap().code, "ERR_ENTRYPOINT_REQUIRED");
    assert_eq!(delete_entry(&project, "manifest.json", "index.md").err().unwrap().code, "ERR_PATH_INVALID");
    assert_eq!(delete_entry(&project, "chapters/nope.md", "index.md").err().unwrap().code, "ERR_NOT_FOUND");

    let reopened = delete_entry(&project, "chapters/two.md", "index.md").expect("delete ok");
    assert!(reopened.find("chapters/two.md").is_none());
    assert_eq!(reopened.documents().len(), 2);
    assert_eq!(reopened.entry_point().unwrap(), "index.md");
    assert_eq!(reopened.read_bytes("index.md").unwrap(), project.read_bytes("index.md").unwrap());
    assert_eq!(reopened.read_bytes("chapters/one.md").unwrap(), project.read_bytes("chapters/one.md").unwrap());

    // Deleting down to the entry point alone still works; the entry point stays protected.
    let after = delete_entry(&reopened, "chapters/one.md", "index.md").unwrap();
    assert_eq!(after.documents(), vec!["index.md".to_string()]);
    assert_eq!(delete_entry(&after, "index.md", "index.md").err().unwrap().code, "ERR_ENTRYPOINT_REQUIRED");

    // Resources can be deleted too; everything else stays byte-identical.
    let round = open_ready("round-trip.mdz");
    let trimmed = delete_entry(&round, "data/table.csv", "index.md").unwrap();
    assert!(trimmed.find("data/table.csv").is_none());
    assert_eq!(trimmed.read_bytes("extensions/custom-state.bin").unwrap(), round.read_bytes("extensions/custom-state.bin").unwrap());
    assert_eq!(trimmed.read_bytes("index.md").unwrap(), round.read_bytes("index.md").unwrap());
}

#[test]
fn setting_entry_point_persists_and_protects_the_new_entry() {
    let project = open_ready("project-mode.mdz");
    let reopened = set_entry_point(&project, "chapters/two.md").expect("set ok");
    assert_eq!(reopened.entry_point().unwrap(), "chapters/two.md");
    let manifest = Value::Object(reopened.manifest().unwrap().clone());
    assert_eq!(manifest.pointer("/entryPoint").and_then(|v| v.as_str()), Some("chapters/two.md"));
    assert_eq!(manifest.pointer("/producer/application/name").and_then(|v| v.as_str()), Some("Flowmd"));
    assert_eq!(reopened.documents().len(), 3, "no document is lost when changing the entry point");

    // The former entry point becomes deletable; the new one is protected.
    let ep = reopened.entry_point().unwrap();
    let after = delete_entry(&reopened, "index.md", &ep).expect("old entry deletable");
    assert!(after.documents().iter().all(|d| *d != "index.md"));
    assert_eq!(delete_entry(&after, "chapters/two.md", &ep).err().unwrap().code, "ERR_ENTRYPOINT_REQUIRED");

    // Invalid targets: missing documents, manifest, non-Markdown entries.
    assert_eq!(set_entry_point(&project, "chapters/nope.md").err().unwrap().code, "ERR_ENTRYPOINT_MISSING");
    assert_eq!(set_entry_point(&project, "manifest.json").err().unwrap().code, "ERR_PATH_INVALID");
    assert_eq!(set_entry_point(&project, "../x.md").err().unwrap().code, "ERR_PATH_INVALID");
    let round = open_ready("round-trip.mdz");
    assert_eq!(set_entry_point(&round, "data/table.csv").err().unwrap().code, "ERR_ENTRYPOINT_MISSING");
}

#[test]
fn binary_files_are_added_verbatim_and_conflicts_rejected() {
    let project = open_ready("project-mode.mdz");
    let png: Vec<u8> = (0..=255u8).chain(*b"\x89PNG\r\n\x1a\n\x00\xff").collect();
    let reopened = add_binary_files(
        &project,
        &[
            ("assets/img/新图.png".to_string(), png.clone()),
            ("assets/style.css".to_string(), b"p{color:red}".to_vec()),
        ],
    )
    .expect("add ok");
    assert_eq!(reopened.read_bytes("assets/img/新图.png").unwrap(), png, "binary bytes preserved");
    assert_eq!(reopened.read_bytes("assets/style.css").unwrap(), b"p{color:red}");
    assert_eq!(reopened.entry_point().unwrap(), "index.md");
    assert_eq!(reopened.documents().len(), 3, "resources are not documents");
    // Survives serialization.
    let round = MdzArchive::open(reopened.as_bytes().to_vec()).expect("reopen");
    assert_eq!(round.read_bytes("assets/img/新图.png").unwrap(), png);

    // Conflicts: existing entry, and the same path twice in one batch.
    assert_eq!(add_binary_files(&reopened, &[("assets/style.css".into(), b"x".to_vec())]).err().unwrap().code, "ERR_PATH_EXISTS");
    assert_eq!(add_binary_files(&reopened, &[("index.md".into(), b"x".to_vec())]).err().unwrap().code, "ERR_PATH_EXISTS");
    assert_eq!(
        add_binary_files(&reopened, &[("a.png".into(), b"1".to_vec()), ("a.png".into(), b"2".to_vec())]).err().unwrap().code,
        "ERR_PATH_EXISTS"
    );
    // Reserved / invalid names and empty batches.
    for bad in ["manifest.json", "/a.png", "../a.png", "a\\b.png", "dir/", ""] {
        assert!(add_binary_files(&reopened, &[(bad.to_string(), b"x".to_vec())]).is_err(), "{bad:?}");
    }
    assert!(add_binary_files(&reopened, &[]).is_err());
}

#[test]
fn new_project_archive_opens_in_project_mode() {
    let bytes = create_project_bytes("我的新归档", "0.1.0").expect("create ok");
    let (archive, entry_point, conformance) = match open_archive_bytes(bytes.clone(), None).unwrap() {
        OpenArchive::Ready { archive, entry_point, conformance, .. } => (archive, entry_point, conformance),
        OpenArchive::NeedChoice { .. } => panic!("fresh archive must not need a choice"),
    };
    assert_eq!(entry_point, "index.md");
    assert_eq!(conformance, "conforming");
    assert_eq!(archive.mode(), Mode::Project);
    assert_eq!(archive.title(), Some("我的新归档"));
    assert_eq!(archive.documents(), vec!["index.md".to_string()]);
    assert!(String::from_utf8_lossy(&archive.read_bytes("index.md").unwrap()).starts_with("# 我的新归档\n"));
    let diags = archive.validate();
    assert!(diags.is_empty(), "fresh archive should validate cleanly: {diags:?}");
    let manifest = Value::Object(archive.manifest().unwrap().clone());
    assert_eq!(manifest.pointer("/mode").and_then(|v| v.as_str()), Some("project"));
    assert_eq!(manifest.pointer("/producer/application/name").and_then(|v| v.as_str()), Some("Flowmd"));
    assert_eq!(manifest.pointer("/producer/core/version").and_then(|v| v.as_str()), Some("0.1.0"));

    // Blank title → manifest keeps no title field; the title falls back to the entry's first heading.
    let untitled = create_project_bytes("   ", "0.1.0").expect("create without title ok");
    match open_archive_bytes(untitled, None).unwrap() {
        OpenArchive::Ready { archive, entry_point, .. } => {
            assert_eq!(entry_point, "index.md");
            let manifest = Value::Object(archive.manifest().unwrap().clone());
            let m_title = manifest.pointer("/title").and_then(|v| v.as_str());
            assert!(m_title.is_none() || m_title == Some("未命名归档"), "unexpected manifest title {m_title:?}");
            assert!(archive.title().is_none() || archive.title() == Some("未命名归档"), "got {:?}", archive.title());
            assert!(String::from_utf8_lossy(&archive.read_bytes("index.md").unwrap()).starts_with("# 未命名归档\n"));
        }
        OpenArchive::NeedChoice { .. } => panic!("unexpected NeedChoice"),
    }
}

#[test]
fn editing_chain_survives_reopen() {
    // create → add file → set entry point → delete old entry → serialize → reopen
    let project = open_ready("project-mode.mdz");
    let a = create_document(&project, "drafts/outline.md", "# 提纲\n").unwrap();
    let b = add_binary_files(&a, &[("drafts/diagram.png".to_string(), vec![1u8, 2, 3, 0, 255])]).unwrap();
    let c = set_entry_point(&b, "drafts/outline.md").unwrap();
    let d = delete_entry(&c, "index.md", &c.entry_point().unwrap()).unwrap();
    let reopened = MdzArchive::open(d.as_bytes().to_vec()).expect("reopen after edits");
    assert_eq!(reopened.entry_point().unwrap(), "drafts/outline.md");
    assert_eq!(reopened.documents(), vec!["chapters/one.md".to_string(), "chapters/two.md".to_string(), "drafts/outline.md".to_string()]);
    assert_eq!(reopened.read_bytes("drafts/diagram.png").unwrap(), vec![1u8, 2, 3, 0, 255]);
    assert!(reopened.find("index.md").is_none());
    assert_eq!(reopened.mode(), Mode::Project);
}

// ---------------------------------------------------------------------------
// Archive editing: rename / move entries
// ---------------------------------------------------------------------------

#[test]
fn rename_moves_documents_and_keeps_entry_point_in_sync() {
    let project = open_ready("project-mode.mdz");
    // rename inside a directory
    let a = rename_entry(&project, "chapters/one.md", "chapters/first.md").expect("rename ok");
    assert!(a.find("chapters/one.md").is_none());
    assert!(a.documents().iter().any(|d| *d == "chapters/first.md"));
    assert_eq!(a.read_bytes("chapters/first.md").unwrap(), project.read_bytes("chapters/one.md").unwrap());
    assert_eq!(a.entry_point().unwrap(), "index.md");
    assert_eq!(a.documents().len(), 3);
    // move to the root; NFD input is normalized to NFC
    let b = rename_entry(&a, "chapters/first.md", "cafe\u{301}.md").expect("move ok");
    assert!(b.find("chapters/first.md").is_none());
    assert!(b.documents().iter().any(|d| *d == "caf\u{e9}.md"));
    assert_eq!(b.read_bytes("caf\u{e9}.md").unwrap(), project.read_bytes("chapters/one.md").unwrap());
    assert_eq!(b.documents().len(), 3);
    // case-only rename works on the case-sensitive archive
    let upper = rename_entry(&project, "chapters/one.md", "chapters/One.md").expect("case rename ok");
    assert!(upper.find("chapters/One.md").is_some());
    assert!(upper.find("chapters/one.md").is_none());

    // moving the entry point carries it along
    let c = rename_entry(&b, "index.md", "home.md").expect("entry rename ok");
    assert_eq!(c.entry_point().unwrap(), "home.md");
    let manifest = Value::Object(c.manifest().unwrap().clone());
    assert_eq!(manifest.pointer("/entryPoint").and_then(|v| v.as_str()), Some("home.md"));
    assert_eq!(c.read_bytes("home.md").unwrap(), project.read_bytes("index.md").unwrap());
    assert_eq!(c.documents().len(), 3, "no document lost");
    assert!(c.find("index.md").is_none());
    assert_eq!(
        delete_entry(&c, "home.md", &c.entry_point().unwrap()).err().unwrap().code,
        "ERR_ENTRYPOINT_REQUIRED"
    );
    // the moved entry point can be renamed again (into a subdirectory)
    let d = rename_entry(&c, "home.md", "docs/home.md").expect("entry move into dir ok");
    assert_eq!(d.entry_point().unwrap(), "docs/home.md");
    assert!(d.documents().iter().any(|doc| *doc == "docs/home.md"));

    // resources can be moved too (bytes preserved, still not documents)
    let round = open_ready("round-trip.mdz");
    let moved = rename_entry(&round, "data/table.csv", "data/tables/renamed.csv").expect("resource move ok");
    assert!(moved.find("data/table.csv").is_none());
    assert_eq!(moved.read_bytes("data/tables/renamed.csv").unwrap(), round.read_bytes("data/table.csv").unwrap());
    assert_eq!(moved.documents(), round.documents());
    assert_eq!(moved.read_bytes("index.md").unwrap(), round.read_bytes("index.md").unwrap());
    assert_eq!(moved.entry_point().unwrap(), "index.md");
    // survives serialization
    let reopened = MdzArchive::open(moved.as_bytes().to_vec()).expect("reopen");
    assert!(reopened.find("data/tables/renamed.csv").is_some());
    assert!(reopened.find("data/table.csv").is_none());
}

#[test]
fn rename_rejects_bad_sources_and_targets() {
    let project = open_ready("project-mode.mdz");
    assert_eq!(rename_entry(&project, "chapters/nope.md", "chapters/x.md").err().unwrap().code, "ERR_NOT_FOUND");
    assert_eq!(rename_entry(&project, "chapters", "part.md").err().unwrap().code, "ERR_NOT_FOUND");
    assert_eq!(rename_entry(&project, "manifest.json", "other.json").err().unwrap().code, "ERR_PATH_INVALID");
    assert_eq!(
        rename_entry(&project, "chapters/one.md", "chapters/one.md").err().unwrap().code,
        "ERR_PATH_INVALID"
    );
    assert_eq!(
        rename_entry(&project, "chapters/one.md", "chapters/two.md").err().unwrap().code,
        "ERR_PATH_EXISTS"
    );
    // a document cannot be renamed onto an existing directory name (nor lose its .md extension)
    assert_eq!(rename_entry(&project, "chapters/one.md", "chapters").err().unwrap().code, "ERR_PATH_INVALID");
    assert_eq!(
        rename_entry(&project, "chapters/one.md", "chapters/one.txt").err().unwrap().code,
        "ERR_PATH_INVALID"
    );
    assert_eq!(
        rename_entry(&project, "chapters/one.md", "../escape.md").err().unwrap().code,
        "ERR_PATH_INVALID"
    );
    assert_eq!(rename_entry(&project, "chapters/one.md", "/abs.md").err().unwrap().code, "ERR_PATH_INVALID");
    assert_eq!(
        rename_entry(&project, "chapters/one.md", "manifest.json").err().unwrap().code,
        "ERR_PATH_INVALID"
    );
    // a file cannot become a directory prefix of another entry
    assert_eq!(
        rename_entry(&project, "chapters/one.md", "index.md/child.md").err().unwrap().code,
        "ERR_PATH_EXISTS"
    );
    // a resource cannot become a Markdown document and vice versa
    let round = open_ready("round-trip.mdz");
    assert_eq!(rename_entry(&round, "data/table.csv", "data/table.md").err().unwrap().code, "ERR_PATH_INVALID");
    assert_eq!(rename_entry(&round, "index.md", "index.txt").err().unwrap().code, "ERR_PATH_INVALID");
    // rejected renames leave the source archive untouched
    assert!(project.find("chapters/one.md").is_some());
    assert!(round.find("data/table.csv").is_some());
}

// ---------------------------------------------------------------------------
// helpers: minimal stored ZIP writer (test-only archives), SHA-256
// ---------------------------------------------------------------------------

/// Minimal stored (method 0) ZIP writer for synthetic archives; UTF-8 names, no extra fields.
fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    let (dos_time, dos_date): (u16, u16) = (0, 0x21); // 1980-01-01
    for (name, data) in entries {
        let name_bytes = name.as_bytes();
        let crc = crc32(data);
        let offset = out.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0x0800u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&dos_time.to_le_bytes());
        out.extend_from_slice(&dos_date.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&dos_time.to_le_bytes());
        central.extend_from_slice(&dos_date.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { 0xEDB8_8320 ^ (crc >> 1) } else { crc >> 1 };
        }
    }
    crc ^ 0xFFFF_FFFF
}

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

/// Dependency-free SHA-256 (FIPS 180-4), used only to verify round-trip byte identity.
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) = (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[test]
fn sha256_helper_matches_known_vector() {
    assert_eq!(hex(&sha256(b"")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert_eq!(hex(&sha256(b"abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
}