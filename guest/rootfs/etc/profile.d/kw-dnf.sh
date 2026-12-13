# unkernel: run package management via sudo for the default unprivileged user.
case $- in *i*)
if [ "${EUID:-$(id -u)}" != 0 ] && command -v sudo >/dev/null 2>&1; then
	alias dnf='sudo dnf' dnf5='sudo dnf5' tdnf='sudo tdnf' yum='sudo yum'
fi
;; esac
