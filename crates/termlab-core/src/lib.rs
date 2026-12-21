//! Termlab core: everything except UI. Agent adapters, pty sessions, scrollback,
//! persistence and (in later milestones) status detection, discovery and the hook receiver.

pub mod adapter;
pub mod db;
pub mod env;
pub mod error;
pub mod git;
pub mod hooks;
pub mod install;
pub mod instructions;
pub mod ipc;
pub mod labels;
pub mod mcp_clients;
pub mod model;
pub mod notes;
pub mod pty;
pub mod remote;
pub mod screen;
pub mod scrollback;
pub mod service;
pub mod status;
pub mod system;
pub mod transcript;
pub mod transport;
pub mod update;

pub use error::{CoreError, Result};
pub use service::{
    CoreEvent, DataDirs, LaunchOptions, OutputText, StartRequest, Termlab, TermlabConfig,
};
