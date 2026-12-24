"""Calls the server with the official Python SDK, as an agent written in Python does.

The other tests use the TypeScript SDK, which shares its protocol code with the server. This client
doesn't. tests/python/run.ts starts it once per connection:

    client.py <mode> <version> http <url>                  token in MCP_TOKEN
    client.py <mode> <version> stdio <command> [argument…]

`mode` is what the SDK's client takes: a protocol version, "auto" or "legacy". `version` is the protocol
version that has to come out of it. Any difference from what the server promises ends with exit code 1.
"""

import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx2
from mcp import Client, MCPError, StdioServerParameters
from mcp.client.streamable_http import streamable_http_client

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
META = {"traceparent": f"00-{TRACE_ID}-00f067aa0ba902b7-01"}


def expect(condition: bool, what: str) -> None:
    if not condition:
        raise AssertionError(what)


@asynccontextmanager
async def connect(mode: str, transport: str, target: list[str]) -> AsyncIterator[Client]:
    if transport == "stdio":
        # The SDK hands the child only a few variables of this process, so the settings are named.
        settings = {name: value for name, value in os.environ.items() if name.startswith(("SAP_", "MCP_", "DOTENV_", "LOG_"))}
        async with Client(StdioServerParameters(command=target[0], args=target[1:], env=settings), mode=mode) as client:
            yield client
        return
    headers = {"Authorization": f"Bearer {os.environ['MCP_TOKEN']}"}
    async with httpx2.AsyncClient(headers=headers, timeout=30) as http:
        async with Client(streamable_http_client(target[0], http_client=http), mode=mode) as client:
            yield client


async def main(mode: str, version: str, transport: str, *target: str) -> None:
    async with connect(mode, transport, list(target)) as client:
        expect(client.protocol_version == version, f"protocol {client.protocol_version}, not {version}")
        # With a fixed version the SDK doesn't ask who the server is.
        if mode != version:
            name = client.server_info.name if client.server_info else None
            expect(name == "sap-integration-suite", f"server {name}")

        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
        expect("sap_cpi_query_entities" in tools, f"tools: {sorted(tools)}")
        expect(all(tool.input_schema["type"] == "object" for tool in tools.values()), "an input schema is no object")
        expect("delete" not in json.dumps(tools["sap_cpi_manage_package"].input_schema), "a read-only caller sees delete")

        packages = await client.call_tool("sap_cpi_query_entities", {"entity": "IntegrationPackages"}, meta=META)
        expect(not packages.is_error, f"tool error: {packages.content}")
        expect(json.loads(packages.content[0].text) == [{"Id": "acme"}], f"packages: {packages.content[0].text}")

        missing = await client.call_tool("sap_cpi_manage_package", {"action": "get", "packageId": "globex"})
        expect(bool(missing.is_error), "a missing package is no error")
        expect(missing.content[0].text.startswith("[UPSTREAM_NOT_FOUND]"), f"error: {missing.content[0].text}")
        error = missing.structured_content or {}
        expect(error.get("error_code") == "UPSTREAM_NOT_FOUND" and error.get("retryable") is False, f"structured error: {error}")

        # The SDK checks a structured result against the schema that the tool publishes, and raises if it doesn't fit.
        diagnosis = "sap_cpi_find_messages_by_business_key"
        expect(tools[diagnosis].output_schema is not None, "no output schema")
        found = await client.call_tool(diagnosis, {"key": "4711"})
        expect(not found.is_error, f"tool error: {found.content}")
        structured = found.structured_content or {}
        expect(structured.get("source", {}).get("customer") == "acme", f"source: {structured.get('source')}")
        [message] = structured["items"]
        expect(message["status"] == "FAILED", f"status: {message}")
        expect(message["untrusted"] == {"integration_flow_id": "acme_orders", "application_message_id": "4711"}, f"untrusted: {message}")

        refused = await client.call_tool(diagnosis, {"key": "4711", "top": "many"})
        expect(bool(refused.is_error), "a wrong argument is no error")
        expect((refused.structured_content or {}).get("error_code") == "INVALID_REQUEST", f"error: {refused.structured_content}")

        try:
            invalid = await client.call_tool("sap_cpi_manage_package", {"action": "delete", "packageId": "acme"})
            expect(bool(invalid.is_error), "a read-only caller can delete")
        except MCPError:
            pass  # Refused by the protocol layer: just as good.

        resources = [str(resource.uri) for resource in (await client.list_resources()).resources]
        expect(len(resources) > 0, "no resources")
        content = await client.read_resource(resources[0])
        expect(len(content.contents[0].text) > 0, "an empty resource")

        prompts = [prompt.name for prompt in (await client.list_prompts()).prompts]
        expect("cpi-troubleshoot-failed-messages" in prompts, f"prompts: {prompts}")

    print(f"{transport} {mode}: protocol {version}, {len(tools)} tools, {len(resources)} resources, {len(prompts)} prompts")


def causes(error: BaseException) -> list[BaseException]:
    """The errors inside the groups that the SDK's task groups wrap around each other."""
    if isinstance(error, BaseExceptionGroup):
        return [cause for inner in error.exceptions for cause in causes(inner)]
    return [error]


try:
    asyncio.run(main(*sys.argv[1:]))
except Exception as error:
    for cause in causes(error):
        print(f"{type(cause).__name__}: {cause}", file=sys.stderr)
    sys.exit(1)
