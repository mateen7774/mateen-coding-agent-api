/**
 * Managed Docker profiles are configuration, not repository behaviour.
 * Repository-declared runtime evidence or an evidence-backed adaptive plan
 * overrides these compatibility profiles whenever a version is known.
 */
export const DEFAULT_DOCKER_IMAGES = Object.freeze({
  node: "node:22-bookworm-slim",
  python: "python:3.12-slim",
  java: "eclipse-temurin:21-jdk",
  "java-maven": "maven:3.9.6-eclipse-temurin-21",
  "java-gradle": "gradle:jdk21-corretto",
  c: "gcc:14",
  cpp: "gcc:14",
  "cpp-cmake": "efficient-ai-cpp-cmake:3",
  dotnet: "mcr.microsoft.com/dotnet/sdk:8.0",
  go: "golang:latest",
  rust: "rust:latest",
  php: "php:8.3-cli",
  "php-composer": "composer:2",
  ruby: "ruby:3.3",
  dart: "dart:latest",
  swift: "swift:latest",
  elixir: "elixir:latest",
  scala: "sbtscala/scala-sbt:eclipse-temurin-21_2.x",
  shell: "bash:5.2",
});
