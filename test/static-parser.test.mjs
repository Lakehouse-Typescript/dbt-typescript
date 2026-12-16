import assert from "node:assert/strict";
import test from "node:test";
import { extractStaticModelTemplate } from "../dist/compiler/static-parser.js";

test("extracts static calls with nested literals and whitespace control", () => {
  const calls = [
    "{{ config() }}",
    "{{- config(materialized='table', tags=['a', 'b',], meta={'nested': [true, false, none, -1.5e2,],}) -}}",
    "{{ ref('orders', version=2) }}",
    '{{ source("raw", "a\\"b") }}',
  ];
  const source = "select '{' as value {# ignored {{ dynamic() }} #}\n" + calls.join("\nfrom ");
  assert.equal(extractStaticModelTemplate(source), calls.join("\n"));
  assert.equal(extractStaticModelTemplate("select 1"), "");
});

test("requests full rendering for dynamic or incomplete expressions", () => {
  for (const source of [
    "{% if flag %}select 1{% endif %}",
    "{# unclosed comment",
    "{{ ref(var('model')) }}",
    "{{ ref(name) }}",
    "{{ ref('a', version=1, 'b') }}",
    "{{ config(tags=['a', 'b') }}",
    "{{ config(meta={'a' 1}) }}",
    "{{ config(tags=['a' 'b']) }}",
    "{{ ref('unterminated) }}",
    "{{ ref('a\\\n') }}",
    "{{ ref('a') | upper }}",
    "{{ other('a') }}",
    "{{ ref('a') }} {{ ref('b' }}",
  ])
    assert.equal(extractStaticModelTemplate(source), undefined, source);
});

test("extracts empty and nested literal containers with whitespace controls", () => {
  const calls = [
    "{{+ config(tags=[], meta={}) +}}",
    "{{ config(meta={'labels': [], 'nested': {'enabled': True, 'other': None},}) }}",
    "{{ config(values=[[], {}, [.5, +1, -2e-3],], flag=False, other=null,) }}",
    "{{ ref('orders', version=2,) }}",
    "{{ source('raw', 'table with spaces') }}",
  ];
  assert.equal(extractStaticModelTemplate(calls.join("\nselect 1\n")), calls.join("\n"));
});

test("falls back for malformed calls and literal containers", () => {
  for (const source of [
    "{{ ref }}",
    "{{ ref() + value }}",
    "{{ ref('orders',) + value }}",
    "{{ ref('orders' 'customers') }}",
    "{{ ref('orders', version==2) }}",
    "{{ config(tags=[variable]) }}",
    "{{ config(meta={variable: 1}) }}",
    "{{ config(meta={'key': variable}) }}",
    "{{ config(meta={'key': 1 'other': 2}) }}",
    "{{ config(tags=['a'}) }}",
    "{{ ref('orders')) }}",
    "{{ ref('line\nbreak') }}",
    "{{ ref('line\\\nbreak') }}",
  ])
    assert.equal(extractStaticModelTemplate(source), undefined, source);
});
