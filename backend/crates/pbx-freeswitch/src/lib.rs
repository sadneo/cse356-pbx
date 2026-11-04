use std::collections::HashMap;

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::post;
use pbx_common::AppState;
use serde::Deserialize;
use serde_qs::axum::QsForm;

mod xml;

#[derive(Deserialize, Debug)]
struct FsLookup {
    section: String,
    // freeswitch always sends this field, but it can be empty
    #[serde(default)]
    key_value: String,
    user: Option<String>,
    domain: Option<String>,
    #[serde(rename = "Caller-Context")]
    context: Option<String>,
    #[serde(flatten)]
    extra: HashMap<String, String>,
}

pub fn router() -> Router<AppState> {
    Router::new().route("/xml", post(lookup))
}

#[tracing::instrument(skip_all)]
async fn lookup(State(state): State<AppState>, QsForm(req): QsForm<FsLookup>) -> impl IntoResponse {
    tracing::debug!(
        section = req.section,
        user = req.user,
        domain = req.domain,
        context = req.context,
        "FreeSWITCH XML lookup"
    );

    tracing::trace!(?req, "FreeSWITCH XML lookup request");

    let template = match req.section.as_str() {
        "directory" if req.domain.as_deref() == Some(state.config().sip_domain.as_str()) => {
            xml::USERS
                .iter()
                .find(|user| Some(user.username) == req.user.as_deref())
                .map(|user| xml::directory(&state.config().sip_domain, user))
        }
        "dialplan" => req
            .context
            .as_deref()
            .filter(|ctx| !ctx.is_empty())
            .or_else(|| Some(req.key_value.as_str()).filter(|val| !val.is_empty()))
            .map(xml::dialplan),
        _ => None,
    };

    let Ok(body) = template.unwrap_or_else(xml::not_found) else {
        tracing::error!("failed to render FreeSWITCH XML");
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };

    (
        [(header::CONTENT_TYPE, "application/xml; charset=utf-8")],
        body,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request, StatusCode, header};
    use pbx_common::AppState;
    use pbx_common::config::{DEFAULT_SIP_DOMAIN, Settings};
    use quick_xml::events::Event;
    use quick_xml::{Reader, XmlVersion};
    use tower::ServiceExt as _;

    async fn xml_response(fields: &[(&str, &str)]) -> String {
        let state = AppState::new(
            Settings {
                db_url: String::new(),
                sip_domain: DEFAULT_SIP_DOMAIN.to_owned(),
                admin_token: String::new(),
                listen: "127.0.0.1:8080".parse().unwrap(),
            },
            (),
        );

        let response = Router::new()
            .nest("/fs", crate::router())
            .with_state(state)
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/fs/xml")
                    .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                    .body(Body::from(serde_urlencoded::to_string(fields).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "application/xml; charset=utf-8"
        );

        let body = to_bytes(response.into_body(), 65536).await.unwrap();
        String::from_utf8(body.to_vec()).unwrap()
    }

    fn attribute(xml: &str, element: &str, attribute: &str) -> String {
        let mut reader = Reader::from_str(xml);
        loop {
            match reader.read_event().unwrap() {
                Event::Start(tag) | Event::Empty(tag) if tag.name().as_ref() == element => {
                    return tag
                        .try_get_attribute(attribute)
                        .unwrap()
                        .unwrap()
                        .normalized_value(XmlVersion::Implicit1_0)
                        .unwrap()
                        .into_owned();
                }
                Event::Eof => panic!("missing XML element {element}"),
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn directory_returns_only_requested_user() {
        for username in ["alice", "charlie", "bob"] {
            let xml = xml_response(&[
                ("section", "directory"),
                ("tag_name", "domain"),
                ("key_name", "name"),
                ("key_value", DEFAULT_SIP_DOMAIN),
                ("domain", DEFAULT_SIP_DOMAIN),
                ("user", username),
                ("action", "sip_auth"),
                ("sip_auth_response", "ignored-extra-form-field"),
            ])
            .await;

            assert_eq!(attribute(&xml, "document", "type"), "freeswitch/xml");
            assert_eq!(attribute(&xml, "section", "name"), "directory");
            assert_eq!(attribute(&xml, "domain", "name"), DEFAULT_SIP_DOMAIN);
            assert_eq!(attribute(&xml, "user", "id"), username);
            assert_eq!(xml.matches("<user id=").count(), 1);
        }
    }

    #[tokio::test]
    async fn unmatched_lookups_not_found() {
        for fields in [
            vec![
                ("section", "directory"),
                ("domain", DEFAULT_SIP_DOMAIN),
                ("user", "unknown"),
            ],
            vec![
                ("section", "directory"),
                ("domain", "wrong.example.org"),
                ("user", "alice"),
            ],
            vec![("section", "directory"), ("domain", DEFAULT_SIP_DOMAIN)],
            vec![("section", "directory"), ("user", "alice")],
            vec![("section", "configuration")],
            vec![("section", "dialplan")],
            vec![
                ("section", "dialplan"),
                ("Caller-Context", ""),
                ("key_value", ""),
            ],
        ] {
            let xml = xml_response(&fields).await;
            assert_eq!(attribute(&xml, "section", "name"), "result");
            assert_eq!(attribute(&xml, "result", "status"), "not found");
        }
    }

    #[tokio::test]
    async fn dialplan_renders_in_requested_context() {
        for context in ["tenant_1", "tenant_2", "public", "unknown_context"] {
            let xml = xml_response(&[
                ("section", "dialplan"),
                ("Caller-Context", context),
                ("key_value", "ignored_when_caller_context_is_present"),
                ("Caller-Destination-Number", "1001"),
            ])
            .await;
            assert_eq!(attribute(&xml, "section", "name"), "dialplan");
            assert_eq!(attribute(&xml, "context", "name"), context);
        }
    }

    #[tokio::test]
    async fn dialplan_empty_context_fallback() {
        for fields in [
            vec![("section", "dialplan"), ("key_value", "tenant_2")],
            vec![
                ("section", "dialplan"),
                ("Caller-Context", ""),
                ("key_value", "tenant_2"),
            ],
        ] {
            let xml = xml_response(&fields).await;
            assert_eq!(attribute(&xml, "context", "name"), "tenant_2");
        }
    }

    #[tokio::test]
    async fn accept_repeated_fields() {
        let xml = xml_response(&[
            ("section", "dialplan"),
            ("tag_name", "context"),
            ("key_name", "name"),
            ("key_value", "tenant_1"),
            ("section", "dialplan"),
        ])
        .await;
        assert_eq!(attribute(&xml, "context", "name"), "tenant_1");
    }
}
