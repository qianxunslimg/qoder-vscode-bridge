#!/usr/bin/env bash
set -euo pipefail

tag="${GITHUB_REF_NAME:?GITHUB_REF_NAME is required}"
vsix="${1:?VSIX path is required}"
vsix_dir="$(dirname "${vsix}")"
vsix_name="$(basename "${vsix}")"
if [[ "${vsix_dir}" == "." ]]; then
  checksum="SHA256SUMS"
else
  checksum="${vsix_dir}/SHA256SUMS"
fi

if [[ ! -f "${vsix}" ]]; then
  echo "VSIX asset not found: ${vsix}" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  (cd "${vsix_dir}" && sha256sum "${vsix_name}") > "${checksum}"
elif command -v shasum >/dev/null 2>&1; then
  (cd "${vsix_dir}" && shasum -a 256 "${vsix_name}") > "${checksum}"
else
  echo "Neither sha256sum nor shasum is available to generate SHA256SUMS." >&2
  exit 1
fi
if [[ ! -s "${checksum}" ]]; then
  echo "Failed to generate ${checksum}." >&2
  exit 1
fi
echo "Generated ${checksum}:"
cat "${checksum}"

if gh release view "${tag}" >/dev/null 2>&1; then
  echo "Release ${tag} already exists; replacing its VSIX and checksum assets."
  gh release upload "${tag}" "${vsix}" "${checksum}" --clobber
else
  echo "Creating GitHub Release ${tag}."
  gh release create "${tag}" "${vsix}" "${checksum}" \
    --verify-tag \
    --title "${tag}" \
    --generate-notes
fi
