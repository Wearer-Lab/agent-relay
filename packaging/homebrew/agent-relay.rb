class AgentRelay < Formula
  desc "Agent Relay v2 — Rust + SQLite WAL + UDS/WS multi-agent coordination daemon"
  version "2.0.0"
  license "MIT"

  def install
    bin.install "agent-relay"
  end

  test do
    assert_match "recommendCloudSpillover", shell_output("#{bin}/agent-relay gate")
  end
end
