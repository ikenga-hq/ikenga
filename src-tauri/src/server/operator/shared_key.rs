//! Where the shared Claude key and GitHub's are kept (`access::ai_key`,
//! `access::services`): a secret store of the server's own,
//! `operator/shared-ai/secrets/`, sealed the way each person's is under
//! `principals/`, and readable by root alone.

use std::os::unix::fs::DirBuilderExt;
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use sqlx::SqlitePool;
use tokio::sync::Mutex;

use super::secrets_kek::{KekOwner, SecretsKek};
use super::OperatorRoot;
use crate::access::ai_key::{Key, Vault};
use crate::secrets::{PrincipalStore, SecretsStore};

/// Under `operator/`.
pub const DIR: &str = "shared-ai";
/// Stands where a store has its person's id.
pub const STORE_ID: &str = "shared-ai-key";

/// The same store for each of the two, which sees only what is its own.
pub struct SharedKeyVault {
    inner: Arc<Inner>,
    /// What the names of its keys begin with.
    prefix: &'static str,
}

struct Inner {
    root: OperatorRoot,
    owner: KekOwner,
    pool: SqlitePool,
    open: Mutex<Option<Arc<PrincipalStore>>>,
}

impl SharedKeyVault {
    pub fn new(root: OperatorRoot, owner: KekOwner, pool: SqlitePool) -> Self {
        Self {
            inner: Arc::new(Inner {
                root,
                owner,
                pool,
                open: Mutex::default(),
            }),
            prefix: "key-",
        }
    }

    /// The same store, for `access::services`.
    pub fn for_services(&self) -> Self {
        Self {
            inner: self.inner.clone(),
            prefix: "github-",
        }
    }

    fn own<'a>(&self, id: &'a str) -> anyhow::Result<&'a str> {
        anyhow::ensure!(id.starts_with(self.prefix), "not a key of this kind");
        Ok(id)
    }
}

impl Inner {
    fn dir(&self) -> PathBuf {
        self.root.operator_dir().join(DIR)
    }

    /// `None`: nothing was ever kept, and `make` doesn't say to begin.
    async fn store(&self, make: bool) -> anyhow::Result<Option<Arc<PrincipalStore>>> {
        let mut open = self.open.lock().await;
        if let Some(store) = &*open {
            return Ok(Some(store.clone()));
        }
        let dir = self.dir();
        if !make && !dir.try_exists()? {
            return Ok(None);
        }
        let mut conn = self.pool.acquire().await?;
        let kek = SecretsKek::load_or_create(&self.root, self.owner, &mut conn).await?;
        let key = kek
            .wrap_key_for_str(STORE_ID)
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        let store = Arc::new(PrincipalStore::open(&dir, &key)?);
        *open = Some(store.clone());
        Ok(Some(store))
    }
}

impl Vault for SharedKeyVault {
    fn put<'a>(&'a self, id: &'a str, key: &'a Key) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let store = self.inner.store(true).await?;
            let store = store.ok_or_else(|| anyhow::anyhow!("no store"))?;
            Ok(store.set(self.own(id)?, key.expose())?)
        })
    }

    fn get<'a>(&'a self, id: &'a str) -> BoxFuture<'a, anyhow::Result<Option<String>>> {
        Box::pin(async move {
            match self.inner.store(false).await? {
                Some(store) => Ok(store.get(self.own(id)?)?),
                None => Ok(None),
            }
        })
    }

    fn keep_only<'a>(&'a self, id: Option<&'a str>) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let Some(store) = self.inner.store(false).await? else {
                return Ok(());
            };
            for meta in store.list_meta()? {
                if meta.name.starts_with(self.prefix) && Some(meta.name.as_str()) != id {
                    store.delete(&meta.name)?;
                }
            }
            Ok(())
        })
    }
}
