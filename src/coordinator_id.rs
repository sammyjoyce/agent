use std::{
    fmt,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

use anyhow::{Context, Result, bail, ensure};

use crate::store_reader::{
    FIRST_STAMPED_READER, LEGACY_READER, MINIMUM_READER_PREFIX, READER_VERSION,
};

/// Persistent identity of one coordinator state directory, so a phone can tell
/// two coordinators apart and notice when fresh state replaced the one it knew.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(transparent)]
pub struct CoordinatorId(uuid::Uuid);

const COORDINATOR_ID_FILE: &str = "coordinator-id";
const COORDINATOR_ID_TEMPORARY: &str = "coordinator-id.tmp";

pub(crate) trait ExclusiveStateDirectory {
    fn root(&self) -> &Path;
}

impl CoordinatorId {
    pub(crate) fn load_or_mint(state: &impl ExclusiveStateDirectory) -> Result<Self> {
        if let Some(id) = Self::open_and_upgrade(state)? {
            return Ok(id);
        }
        let id = Self(uuid::Uuid::new_v4());
        CoordinatorIdFile::save(state, id)?;
        Ok(id)
    }

    pub(crate) fn open_and_upgrade(state: &impl ExclusiveStateDirectory) -> Result<Option<Self>> {
        let Some(file) = CoordinatorIdFile::read(state.root())? else {
            return Ok(None);
        };
        if file.minimum_reader < READER_VERSION {
            CoordinatorIdFile::save(state, file.id)?;
        }
        Ok(Some(file.id))
    }

    pub fn read(state: &Path) -> Result<Option<Self>> {
        Ok(CoordinatorIdFile::read(state)?.map(|file| file.id))
    }

    pub(crate) fn ensure_readable(state: &Path) -> Result<()> {
        Self::read(state).map(|_| ())
    }
}

struct CoordinatorIdFile {
    id: CoordinatorId,
    minimum_reader: u32,
}

impl CoordinatorIdFile {
    fn read(state: &Path) -> Result<Option<Self>> {
        let path = state.join(COORDINATOR_ID_FILE);
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(error).with_context(|| format!("Could not open {}", path.display()));
            }
        };
        let text = std::io::read_to_string(file)
            .with_context(|| format!("Could not read {}", path.display()))?;
        let (identity, minimum_reader) = match text.split_once(MINIMUM_READER_PREFIX) {
            None => (text.as_str(), LEGACY_READER),
            Some((id, version)) => {
                let reader = version.parse::<u32>().context("Invalid minimum reader")?;
                ensure!(
                    reader >= FIRST_STAMPED_READER && reader.to_string() == version,
                    "Invalid minimum reader"
                );
                ensure!(
                    reader <= READER_VERSION,
                    "{} requires reader {reader}, this build supports {READER_VERSION}",
                    state.display()
                );
                (id, reader)
            }
        };
        match identity.parse::<CoordinatorId>() {
            Ok(id) if id.to_string() == identity => Ok(Some(Self { id, minimum_reader })),
            _ => bail!(
                "{} is not a coordinator ID; restore it instead of deleting it, because a new ID unpairs every phone",
                path.display()
            ),
        }
    }

    fn save(directory: &impl ExclusiveStateDirectory, id: CoordinatorId) -> Result<()> {
        let state = directory.root();
        let temporary = state.join(COORDINATOR_ID_TEMPORARY);
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .context("Could not create the coordinator ID")?;
        write!(file, "{id}{MINIMUM_READER_PREFIX}{READER_VERSION}")?;
        file.sync_all()?;
        fs::rename(&temporary, state.join(COORDINATOR_ID_FILE))
            .context("Could not save the coordinator ID")?;
        File::open(state)?.sync_all()?;
        Ok(())
    }
}

/// Accepts any UUID spelling, so two IDs compare by value, never by text.
impl std::str::FromStr for CoordinatorId {
    type Err = uuid::Error;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        uuid::Uuid::try_parse(text).map(Self)
    }
}

impl fmt::Display for CoordinatorId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.hyphenated().fmt(f)
    }
}

#[cfg(test)]
mod tests {
    use super::{COORDINATOR_ID_FILE, COORDINATOR_ID_TEMPORARY, CoordinatorId};
    use crate::runtime::WriterLock;
    use crate::store_reader::{MINIMUM_READER_PREFIX, READER_VERSION};
    use std::{fs, os::unix::fs::PermissionsExt, path::Path};

    fn load_or_mint(state: &Path) -> anyhow::Result<CoordinatorId> {
        CoordinatorId::load_or_mint(&WriterLock::acquire(state)?)
    }

    #[test]
    fn upgrade_fences_the_old_uuid_reader_and_keeps_the_same_coordinator() {
        let state = tempfile::tempdir().unwrap();
        let path = state.path().join(COORDINATOR_ID_FILE);
        let id = "0f5a3c2e-7b1d-4e8f-9a6b-1c2d3e4f5a6b";
        fs::write(&path, id).unwrap();
        let opened = load_or_mint(state.path()).unwrap();
        assert_eq!(opened.to_string(), id);
        assert!(uuid::Uuid::try_parse(&fs::read_to_string(&path).unwrap()).is_err());
        assert_eq!(CoordinatorId::read(state.path()).unwrap(), Some(opened));
        let next = READER_VERSION + 1;
        let future = format!("{id}{MINIMUM_READER_PREFIX}{next}");
        fs::write(&path, &future).unwrap();
        let error = load_or_mint(state.path()).unwrap_err();
        assert!(
            error
                .to_string()
                .contains(&format!("requires reader {next}")),
            "{error:#}"
        );
        assert_eq!(fs::read_to_string(path).unwrap(), future);
    }

    #[test]
    fn minted_id_is_private_canonical_and_reloads_unchanged() {
        let state = tempfile::tempdir().unwrap();
        let minted = load_or_mint(state.path()).unwrap();
        let path = state.path().join(COORDINATOR_ID_FILE);
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(
            text,
            format!("{minted}{MINIMUM_READER_PREFIX}{READER_VERSION}")
        );
        assert_eq!(minted.0.get_version_num(), 4);
        assert_eq!(text, text.to_lowercase());
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(load_or_mint(state.path()).unwrap(), minted);
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
    }

    #[test]
    fn separate_state_directories_have_different_ids() {
        let work = tempfile::tempdir().unwrap();
        let personal = tempfile::tempdir().unwrap();
        assert_ne!(
            load_or_mint(work.path()).unwrap(),
            load_or_mint(personal.path()).unwrap()
        );
    }

    #[test]
    fn malformed_id_is_an_error_and_is_never_replaced() {
        let valid = "0f5a3c2e-7b1d-4e8f-9a6b-1c2d3e4f5a6b";
        for malformed in [
            String::new(),
            "not a coordinator".into(),
            format!("{valid}\n"),
            valid.to_uppercase(),
            valid.replace('-', ""),
        ] {
            let state = tempfile::tempdir().unwrap();
            let path = state.path().join(COORDINATOR_ID_FILE);
            fs::write(&path, &malformed).unwrap();
            let error = load_or_mint(state.path()).unwrap_err();
            assert!(
                error.to_string().contains("is not a coordinator ID"),
                "{error:#}"
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), malformed);
        }
    }

    #[test]
    fn read_never_mints() {
        let state = tempfile::tempdir().unwrap();
        assert_eq!(CoordinatorId::read(state.path()).unwrap(), None);
        assert!(!state.path().join(COORDINATOR_ID_FILE).exists());
        let minted = load_or_mint(state.path()).unwrap();
        assert_eq!(CoordinatorId::read(state.path()).unwrap(), Some(minted));
    }

    #[test]
    fn leftover_temporary_file_from_a_crashed_mint_is_ignored() {
        let state = tempfile::tempdir().unwrap();
        fs::write(
            state.path().join(COORDINATOR_ID_TEMPORARY),
            "0f5a3c2e-7b1d-4e8f",
        )
        .unwrap();
        let minted = load_or_mint(state.path()).unwrap();
        assert!(!state.path().join(COORDINATOR_ID_TEMPORARY).exists());
        assert_eq!(load_or_mint(state.path()).unwrap(), minted);
    }
}
