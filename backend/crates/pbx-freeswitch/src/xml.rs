use askama::Template;

const SIP_PASSWORD: &str = "a-long-test-sip-password";

pub(super) struct FsUser {
    pub(super) username: &'static str,
    tenant_id: u32,
    account_id: u32,
    extension: &'static str,
}

pub(super) const USERS: [FsUser; 3] = [
    FsUser {
        username: "alice",
        tenant_id: 1,
        account_id: 1,
        extension: "1001",
    },
    FsUser {
        username: "charlie",
        tenant_id: 1,
        account_id: 2,
        extension: "1002",
    },
    FsUser {
        username: "bob",
        tenant_id: 2,
        account_id: 3,
        extension: "1001",
    },
];

#[derive(Template)]
#[template(path = "not_found.xml")]
struct NotFound;

#[derive(Template)]
#[template(path = "user_directory.xml")]
struct UserDirectory<'a> {
    domain: &'a str,
    username: &'a str,
    a1_hash: String,
    tenant_id: u32,
    account_id: u32,
    extension: &'a str,
}

#[derive(Template)]
#[template(path = "dialplan_info.xml")]
struct DialplanInfo<'a> {
    context: &'a str,
}

pub(super) fn directory(domain: &str, user: &FsUser) -> askama::Result<String> {
    // SIP Digest A1 hashes include the authentication realm, not just the password.
    let a1_hash = format!(
        "{:x}",
        md5::compute(format!("{}:{domain}:{SIP_PASSWORD}", user.username))
    );

    UserDirectory {
        domain,
        username: user.username,
        a1_hash,
        tenant_id: user.tenant_id,
        account_id: user.account_id,
        extension: user.extension,
    }
    .render()
}

pub(super) fn dialplan(context: &str) -> askama::Result<String> {
    DialplanInfo { context }.render()
}

pub(super) fn not_found() -> askama::Result<String> {
    NotFound.render()
}
