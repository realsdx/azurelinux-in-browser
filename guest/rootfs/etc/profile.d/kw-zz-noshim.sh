# Keep a pure Azure Linux PATH: omit unkernel's auto-download shims (/usr/lib/kw/bin).
case ":$PATH:" in
*:/usr/lib/kw/bin:*)
	_p=:$PATH:
	_p=${_p%%:/usr/lib/kw/bin:*}:${_p#*:/usr/lib/kw/bin:}
	_p=${_p#:}
	PATH=${_p%:}
	unset _p
	export PATH
	;;
esac
